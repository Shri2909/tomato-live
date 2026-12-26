# Tomato Live

Order dispatch and live tracking backend.

**Live:** https://tomato-live-9em7.onrender.com ([API docs](https://tomato-live-9em7.onrender.com/docs)), on Render's free plan, which sleeps when idle: the first requests after a quiet period may be slow or get 502, so try again.

## Setup
Needs Node 26 and Docker.

```bash
npm ci
cp .env.example .env              # then set JWT_SECRET, WEBHOOK_SECRET and ADMIN_PASSWORD
docker compose up -d              # Postgres 18 and Valkey 8
npm run dev                       # http://localhost:3000, API docs at /docs
```

Database migrations run automatically at startup.

| Command | What it does |
|---|---|
| `npm test` | Unit and integration tests (integration tests start their own containers) |
| `npm run typecheck` | Type check source and tests |
| `npm run build` then `npm start` | Production build; `start` reads settings from the environment |

## API

| Endpoint | What it does |
|---|---|
| `POST /api/auth/login` | `{"email","password"}` → `{"token","user":{"id","role"}}` |
| `POST /api/eval/actors` | Test hook, see below |
| `POST /api/orders` | Place an order (customer, with `Idempotency-Key`), see Orders |
| `GET /api/orders/:id` | Read it: its customer, restaurant, assigned or offered rider, or admin |
| `POST /api/orders/:id/status` | `{"status","reason"?}`: move the order on, or cancel it |
| `POST /api/payments/webhook` | Signed payment event from the mock provider, see Payments |
| `POST /api/riders/:id/location` | `{"lat","lng"}` from that rider, see Rider locations |
| `GET /api/riders/:id/offers` | `{"offers":[{"offer_id","order_id"}]}`: that rider or admin, see Dispatch |
| `POST /api/riders/:id/offers/:offerId/accept` | Take the order, within 30 s, see Dispatch |
| `GET /api/orders/:id/track` | Live status, rider position and ETA over SSE: that customer or admin, see Live tracking |
| `POST /api/support/ask` | `{"question","order_id"?}`: that customer or admin, see AI support |
| `GET /api/admin/delays` | Admin: open orders that are late, and why, see AI support |
| `GET /health`, `/health/ready` | Process is up; database and Redis are reachable |
| `GET /docs` | OpenAPI UI (`/docs/json` for the document) |

Protected routes take `Authorization: Bearer <token>`. Tokens last 7 days. Every error looks like `{"error":{"code","message"}}`.

```bash
curl -s http://localhost:3000/api/auth/login -H 'content-type: application/json' \
  -d '{"email":"customer@tomato.test","password":"tomato-demo-customer-2026"}'
```

## Orders

```bash
curl -s http://localhost:3000/api/orders -H "authorization: Bearer $TOKEN" \
  -H 'idempotency-key: order-1' -H 'content-type: application/json' \
  -d '{"restaurant_id":"<uuid>","items":[{"name":"Pizza","price":200,"qty":2}],"delivery_location":{"lat":12.9716,"lng":77.5946}}'
```

The brief gives no order body, so only `restaurant_id` (or `restaurantId`) is required. Restaurant ids come from the test hook.

| Field | Default when left out | Accepted if sent |
|---|---|---|
| `items` | one item with the three defaults below | 1 to 100 items |
| `items[].name` | `"Item"` | 1 to 100 characters |
| `items[].price` | `100` | whole number, 1 to 10,000,000 |
| `items[].qty` (or `quantity`) | `1` | whole number, 1 to 1,000 |
| `delivery_location` (or `dropoff`, `location`, `deliveryLocation`, `delivery`, `customer_location`, or `lat` and `lng` in the body itself) | the restaurant's position | both `lat`/`latitude` and `lng`/`longitude`/`lon` |
| `total` | the sum of the items | read only when `items` is left out: whole number, 1 to 2,147,483,647 |

The fields above are checked when sent (400 if wrong, including text that holds a NUL or half an emoji). Unknown and misspelled fields are not checked, only ignored (see Known limits). If two delivery fields disagree, the first one named in this order that is not `{}` wins: `delivery_location`, `dropoff`, `location`, `deliveryLocation`, `delivery`, `customer_location`, then `lat`/`lng` in the body. The last three names are read only if they hold a coordinate. The server computes `total` as the sum of price × quantity, so a `total` sent with items is ignored. Sent without items, it becomes the price of the one default item. A total above 2,147,483,647, the most the database column holds, is refused with 400.

**Repeats.** `Idempotency-Key` is required (1 to 200 characters, bare or quoted) and belongs to one customer.

| Request | Answer |
|---|---|
| Same key, same body (key order and spacing aside) | the stored first 201, even if the order has moved on since |
| Same key while the first is still running | 409 `IDEMPOTENCY_KEY_IN_PROGRESS`, send it again shortly |
| Same key, any other difference, even in an ignored field | 422 `IDEMPOTENCY_KEY_REUSED` |
| Same key after a request that failed | treated as new |

**Status changes.** Anything not in this table is refused.

| To | From | Who |
|---|---|---|
| `ACCEPTED` | `PLACED`, and paid | the order's restaurant |
| `READY` | `ACCEPTED` | the order's restaurant |
| `PICKED_UP` | `READY` | the assigned rider |
| `DELIVERED` | `PICKED_UP` | the assigned rider |
| `CANCELLED` | `PLACED` | the order's customer or restaurant, admin |
| `CANCELLED` | `ACCEPTED`, `READY` | the order's restaurant, admin |
| `CANCELLED` | `PICKED_UP` | admin |

A 503 does not say whether the work was done. Sending the same create again with the same key is safe: it returns the order already made, or makes it. A status change sent again answers 409 naming the current status if the first one went through.

Sending the current status again is 409 `ILLEGAL_TRANSITION`, naming that status. Delivering or cancelling frees the rider's slot and closes open offers. A cancelled paid order is not refunded (payments are a mock).

## Payments

The provider calls `POST /api/payments/webhook`. It needs no token; the signature proves who sent it.

```
X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>

{"id":"evt_1","type":"payment.succeeded","data":{"order_id":"<uuid>","amount":400}}
```

The key is `WEBHOOK_SECRET` exactly as set, any `whsec_` prefix included. The signature covers the bytes as sent. `t` may differ from the server's clock by 300 seconds either way. Spaces around the commas and uppercase hex are accepted. `amount` must equal the order's `total`, in the same unit.

| Request | Answer |
|---|---|
| Valid payment | 200 `{"received":true}`; `payment_status` becomes `PAID`, `status` stays `PLACED` for the restaurant to accept |
| The same event id again for that order | 200 `{"received":true,"duplicate":true}`, nothing changes |
| A new event id for a paid order, or another event `type` | 200 `{"received":true}`, nothing changes |
| Signature missing, malformed, wrong or too old | 401 `INVALID_SIGNATURE` |
| Signed, but not JSON or a field missing or of the wrong type | 400 `VALIDATION_ERROR` |
| Unknown order | 404 `NOT_FOUND` |
| Amount differs from the total | 422 `AMOUNT_MISMATCH` |
| Unpaid order that was cancelled | 409 `ORDER_CANCELLED` |
| Event id already used for another order | 409 `EVENT_ID_REUSED` |

A refused event is not recorded, so a corrected one can be sent under the same id. A 503 is safe to send again.

To pay an order placed by the demo customer:

```bash
read -rs WEBHOOK_SECRET && export WEBHOOK_SECRET   # paste the server's secret; it is not echoed
node scripts/pay.ts http://localhost:3000 <order-id>
```

## Rate limits
| Route | Counted per | Burst | Then |
|---|---|---|---|
| `POST /api/orders` | customer | 600 | 10 a second |
| `POST /api/riders/:id/location` | rider | 60 | 5 a second |
| `POST /api/auth/login` | caller's IP (IPv6: its /64) | 30 | 1 every 5 seconds |

Past the limit the answer is 429 `RATE_LIMITED` with `Retry-After` (seconds). These routes also send `x-ratelimit-limit` and `x-ratelimit-remaining`. The payment webhook, the test hooks, offers and accept are not limited. `POST /api/support/ask` has its own limit (see AI support).

See a 429 on the live demo, using pings (it creates one test rider, far from everyone, and sends 200 pings, 50 at a time):

```bash
U=https://tomato-live-9em7.onrender.com
R=$(curl -s $U/api/eval/actors -H 'content-type: application/json' -d '{"riders":1,"near":{"lat":-45,"lng":-120}}')
curl -s -Z --parallel-max 50 -o /dev/null -w '%{http_code}\n' -d '{"lat":-45,"lng":-120}' -H 'content-type: application/json' \
  -H "authorization: Bearer $(echo "$R" | sed 's/.*"token":"\([^"]*\)".*/\1/')" \
  "$U/api/riders/$(echo "$R" | sed 's/.*"id":"\([^"]*\)".*/\1/')/location?n=[1-200]" | sort | uniq -c
```

About 60 to 100 answers are 200 (the burst, plus what refilled while sending) and the rest 429.

**Why the order limit is so generous.** The brief's load test is 300 orders in 2 minutes, and it may send them all from one customer, all at once, with retries. A bucket of 600 holds that twice. So it stops a runaway client, not a patient attacker. The ping limit is 25 times what a rider sends (one every 5 seconds).

- **How:** a token bucket per caller in Redis, one short Lua script (`src/plugins/rate-limit.ts`), so requests in parallel or on two servers cannot take the same token.
- **If Redis is down or slow** (no answer in 100 ms), the request is allowed, and Redis is not asked again for 5 seconds.
- **Login** is limited only when `CLIENT_IP_HEADER` names a header the host's proxy sets (`cf-connecting-ip` on Render). `X-Forwarded-For` is never read.
- **Off switch:** `RATE_LIMIT_ENABLED=false`.

## Rider locations

A rider sends their position every 5 seconds:

```
POST /api/riders/<own id>/location      {"lat":12.9716,"lng":77.5946}   ->   200 {"ok":true}
```

`latitude`, `longitude` and `lon` are accepted too. Latitude must be within ±85.05112878 (the limit of Redis GEO) and longitude within ±180, both as numbers, or the answer is 400. Another rider's id is 403; if Redis is unreachable it is 503.

A ping overwrites the rider's last position in Redis; nothing is written to Postgres while the rider stays online. Pings carry no time of their own, so the last to arrive wins. A rider silent for 60 seconds is offline: searches leave them out at once, and a sweep every 2 seconds marks them offline. Their next ping brings them back.

## Dispatch

When an order is `READY`, it is offered to the nearest rider within 5 km of the restaurant who has pinged in the last 60 s and has a free slot. The request that marked it `READY` does not wait: a queue worker does the matching.

```
GET  /api/riders/<own id>/offers                     ->   200 {"offers":[{"offer_id","order_id"}]}
POST /api/riders/<own id>/offers/<offer id>/accept   ->   200 {"offer_id","order_id","status":"ACCEPTED"}
```

| Accept | Answer |
|---|---|
| Within 30 s | 200; the rider is now on the order |
| The same accept again | 200, nothing changes |
| After 30 s | 409 `OFFER_EXPIRED` |
| The order was cancelled meanwhile | 409 `OFFER_NOT_AVAILABLE` |
| Unknown offer, or another rider's | 404 |

- A pending offer holds one of the rider's slots, so a rider is never over capacity.
- A lapsed offer goes to the next rider not yet offered this order. Once all have been, the one offered longest ago gets it again, after a 30 s rest.
- With no rider free, orders wait, oldest first, and are looked at again when a slot frees, a rider comes online, and every 2 s.
- An order `READY` for more than 15 minutes is no longer offered. It stays `READY` until the restaurant or an admin cancels it.
- `DISPATCH_RADIUS_KM` and `DISPATCH_MAX_AGE_MINUTES` change the 5 km and 15 minutes.

**Simulator.** Moves riders, places and pays orders, accepts and delivers, then checks that no order went to two riders, no rider went over capacity and everything was delivered. The server needs `ENABLE_EVAL_HOOKS=true`.

```bash
BASE_URL=http://localhost:3000 WEBHOOK_SECRET=... npx tsx scripts/simulate.ts                 # 300 orders in 2 minutes
BASE_URL=http://localhost:3000 WEBHOOK_SECRET=... npx tsx scripts/simulate.ts --orders 200    # 200 orders, 100 moving riders
```

## Live tracking

```bash
curl -N http://localhost:3000/api/orders/<order id>/track -H "authorization: Bearer $TOKEN"
```

Server-sent events, for the order's customer or an admin. A browser's `EventSource` cannot set a header, so this route alone also takes `?token=<token>`; our logs cut the query off. Each message is unnamed (read it with `onmessage`, not `addEventListener("status")`):

```
id: 4
data: {"type":"status","order_id":"<uuid>","status":"READY","payment_status":"PAID","rider_id":"<uuid>",
       "rider_location":{"lat":12.98,"lng":77.59},"eta_seconds":540,"eta_basis":"live","stale":false,"version":4}
```

| Field | Meaning |
|---|---|
| `type` | `snapshot` (the first message), then `status` (status, payment or rider changed), `location` (the rider pinged), `eta` (only the time left or staleness changed) |
| `eta_seconds` | Seconds to delivery, or `null` once the order is over, its rider has been silent for 60 s, or the search for a rider has stopped (see Dispatch) |
| `eta_basis` | `live` from the rider's position; `estimate` while no rider is assigned |
| `stale` | No rider position, or one older than 15 s |
| `version` | Goes up with every change to the order; also the event `id` |

- Every change to the order is its own message. A comment line every 15 s keeps the connection open.
- The stream closes once the order is `DELIVERED` or `CANCELLED`. Reconnecting with that `Last-Event-ID` answers 204, which stops `EventSource`; with an older id, the final state is sent first.
- A reconnect gets the current state, not the messages missed.
- Before the stream: 401, 403, 404 or 503, in the usual error shape. At most 5 streams per order for one caller (the oldest is ended) and 1,000 in all.

**The ETA is a rough one.** Straight lines at 20 km/h, 10 minutes to prepare from `ACCEPTED`, and 5 minutes to reach the restaurant while nobody is assigned. A rider with two orders is assumed to finish what they carry and what they accepted first; two orders from one restaurant are collected together. So it falls when the order is `READY`, can jump either way when a rider is assigned, rises if the rider picks up another order first, and does not move while the order is `PLACED`.

## AI support

`POST /api/support/ask` with `{"question": "...", "order_id": "..."}` (customer for their own order, or admin). `order_id` is optional (`null` is the same as left out). `message` or `query` are read if `question` is left out.

```json
{"answer":"Your order is ACCEPTED. No delay is detected right now. ...","order_id":"...","status":"ACCEPTED",
 "delay_reason":"ON_TIME","eta_seconds":840,"tool_calls":["classify_delay"],"source":"llm","as_of":"..."}
```

**The model only picks the lookup. The server writes every sentence.** The model sees the question and four tools (`get_order_status`, `get_order_timeline`, `classify_delay`, `cannot_help`), and its reply is reduced to a tool name and a topic. Text it writes is thrown away, so it cannot invent a status, an arrival time, a rider or a refund. It never sees the order, and the tools take no order id: the server picks the order and checks it belongs to the caller before the model is called. The facts are read after the model answers.

- **Model down, slow, out of quota or no key:** still 200, with the same facts, `source: "template"`, and the lookup chosen by a word list.
- **Which order:** `order_id`, else an id written in the question, else your open order from the last 24 hours. Several open: the question is answered for each of the newest three, and you are asked which one you mean. `orderId` is read the same as `order_id`. None open: the latest one. Someone else's order and an unknown id both get the same 404.
- **Languages:** English, Hindi and Hinglish.
- **No arrival time** when it would mislead: unpaid, restaurant late, no rider found or the search stopped, or rider position older than 60 s or unreadable. A position older than 15 s is flagged as possibly off.
- **Delay reasons** come from fixed rules over order times: `PAYMENT_PENDING`, `RESTAURANT_SLOW`, `OFFERS_TIMED_OUT`, `NO_RIDER_AVAILABLE`, `RIDER_EN_ROUTE_DELAY`, else `ON_TIME`. `GET /api/admin/delays` lists open orders that are late or whose rider has gone quiet, paid orders first.
- **Limits:** the model is used for 5 questions per user per minute and 8 in total, at most 2 at once; past that the template answers. Over 30 per user per minute is 429.
- **Settings:** `LLM_API_KEY` (Groq; empty means templates only), `LLM_BASE_URL`, `LLM_MODEL` (default `openai/gpt-oss-20b`), `LLM_TIMEOUT_MS` (default 4000).

## Test logins
Created at startup. These are demo accounts and their passwords are public on purpose.

| Role | Email | Password |
|---|---|---|
| admin | `admin@tomato.test` | `tomato-demo-admin-2026` |
| customer | `customer@tomato.test` | `tomato-demo-customer-2026` |
| restaurant | `restaurant@tomato.test` | `tomato-demo-restaurant-2026` |
| rider | `rider@tomato.test` | `tomato-demo-rider-2026` |

The admin password is whatever `ADMIN_PASSWORD` is set to; the value above is the one used on the demo deployment. The demo restaurant is at latitude 12.9716, longitude 77.5946.

## Test hook
With `ENABLE_EVAL_HOOKS=true`, `POST /api/eval/actors` is open to **anyone, without a token**. It creates riders, restaurants (within 1 km of `near`) and customers, and returns a working token for each. None of them is an admin. One call creates at most 500 riders, 100 restaurants and 500 customers, but calls are not otherwise limited. The demo deployment has it on because the automated tests need it; leave it off anywhere real. When off, the route does not exist (404).

```json
{"riders": 100, "restaurants": 10, "customers": 50, "near": {"lat": 12.9716, "lng": 77.5946}, "rider_capacity": 2}
```

New riders are offline until their first location ping.

## Feature status
| Area | Status |
|---|---|
| Foundation: config, errors, logging, docs, health, migrations | deployed |
| Auth and roles: login, four roles, routes closed by default, seeded accounts, test hook | deployed |
| Orders and status changes: no duplicates, legal changes only | deployed |
| Payments: signed webhook, no double effect, accept only after payment | deployed |
| Rider locations: pings, nearest-rider search, offline after 60 s | built, tested and deployed |
| Dispatch: offers, 30 s accept, capacity, retries | built, tested and deployed; load measurements on live and local differ, see Known limits |
| Live tracking: status, rider position and ETA over SSE | built and tested; deployed, checked on live with one order |
| AI support | built and tested; deployed, checked on live with the real model on one order through its states |
| Bonus: rate limiting on order creation, pings and login | built and tested; deployed, checked on live |

## Known limits
- **A login flood can still slow real logins.** Password checks are deliberately slow, and only 2 run at once with 20 waiting; beyond that login answers 429. One address is also limited (see Rate limits), but a flood from many addresses is not, and people behind one address share its 30. There is no per-account limit, which would let anyone lock the demo accounts.
- **Only three routes are rate limited.** Reads, status changes and streams are not, and neither is the open test hook.
- **The customer sets the prices.** There is no menu, so item prices come from the request and a customer can choose their own total. A real system would look prices up on the server.
- **Misspelled fields are accepted.** The brief gives no order body, so unknown fields are ignored rather than refused. `"item"` for `"items"`, or `"Price"` for `"price"`, gives a 201 with the defaults, and `"address"` delivers to the restaurant. Check `total` and `delivery_location` in the answer.
- **Positions are trusted.** A rider can report any place; there is no check against earlier positions.
- **A rider who accepts and then disappears keeps the order** and the slot. It is not reassigned: the restaurant (before pickup) or an admin can cancel it.
- **Dispatch under load: live and local results differ, and we do not know why.** The live demo is on Render's free instance (listed as 0.1 CPU). Held to 0.1 CPU on a laptop, under the brief's load an order can wait a minute or more for its first offer, where the brief asks for seconds. On live it took about 2 s at worst.

  **Live**, one run on 26 Dec, 300 orders in 2 minutes and 100 riders: all 300 delivered in 161 s; from `READY` until a rider saw the offer p50 0.85 s, p95 1.51 s, worst 2.16 s; no failed requests. Measured from a laptop, so the times include the network. Double assignments and riders over capacity (none) were judged from the API's answers only; the database was not checked. One run, so it may not repeat.

  **Local**, measured with the simulator on a laptop, server held to each size, 300 orders in 2 minutes and 100 riders; time from `READY` until a rider saw the offer, one run each. All 300 were delivered in every run, with no order given to two riders and no rider over capacity.

  | Server CPU | Riders check for offers every | p50 | p95 | worst |
  |---|---|---|---|---|
  | 0.1 | 1 s | 61.8 s | 83.0 s | 84.6 s |
  | 0.1 | 5 s | 38.4 s | 48.3 s | 53.6 s |
  | 0.5 | 1 s | 0.54 s | 0.98 s | 1.12 s |

  A rerun at 0.1 CPU on 26 Dec (looking every 1 s) gave p50 58.9 s, p95 74.8 s, worst 76.4 s, with 19 calls retried and 5 pings failed on 503.

  The 0.1 CPU numbers above are likely high because the laptop was on battery: later the same day, on charger and performance mode, the same cap gave p95 about 1.0 s. Not proven, since the power state of the earlier runs was not recorded, so the numbers are kept.

  On the laptop the limit is CPU: the server uses all of its share handling requests, and matching gets what is left. With a few orders at a time the wait is short.
- **Matching is one order at a time**, nearest rider first. There is no batching or surge handling.
- **If Redis loses its data**, riders reappear at their next ping. One who never pings again is marked offline 60 s later.
- **A customer can see a rider who is delivering someone else first.** With two orders, both customers see the rider's position; the other delivery address is never sent.
- **Tracking under load was measured once.** On 26 Dec, on the live demo, 300 orders in 2 minutes each had a stream open (198 at once at the peak) and all 300 saw `DELIVERED`. Not tried there: more streams than that, or a redeploy with streams open.
- **Support is not a tool loop.** The model picks a lookup and the server runs it and writes the answer; the result is never sent back to the model. Why: a model that reads the result also writes the reply, and could then state a status, time or refund that is not true. It also halves the calls against a small free quota. The cost is that answers read like fixed sentences.
- **Support answers one question at a time.** "When did I order and when will it arrive?" gets one of the two, since one lookup is run. Why: running every call the model returns would need rules for combining and ordering the answers, and the rest of the question can simply be asked again. A refund or cancel request asked along with another question is still answered: the server adds that refusal from a word list, so a wording the list does not know can be missed.
- **Support understands less than it sounds.** It answers from four lookups. A question the model or the word list misreads gets a true answer to a different question. The delay thresholds are our own rules of thumb.
- **Support's model quota is shared.** A few busy users can use it up; answers then come from templates.
- **Support asks slow other requests on a small CPU.** At 0.1 CPU on a laptop with a stand-in model and 20 rider pings/s, ping p95 was 6 ms alone, 481 ms with 1 ask/s and 217 ms with 5 asks/s (the first used the model for 8 of 29, the second for none). No request failed. One run each, 30 s each.
- **Some body shapes are refused.** Items as plain strings, a decimal price, `{"to":...}` instead of `status`, and a ping position that is nested or sent as text answer 400. The brief gives no body for these, and guessing more shapes would loosen validation.
- **The demo admin password is public.** Anyone who reads this file can sign in as admin on the live demo, read any order and cancel it. It is published so the graders can use it; a real deployment would keep it private.
- **No refunds.** A paid order can still be cancelled, and nothing returns the money (payments are a mock). A payment refused for a cancelled order is only logged, not stored.
- **Replays inside 300 seconds** are answered 200 with no effect, not refused, because an honest provider sends the same event again when it misses our answer. The brief says replayed webhooks are rejected: here that means one older than 300 seconds (401), and no replay has a second effect.
- **Idempotency keys never expire**, so the table grows by one row per order.
- **A token outlives its user.** Placing an order with the token of a deleted user answers 500.

## AI usage log
| Date | What AI did | What I checked or changed |
|---|---|---|
| 25 Dec | Claude Code: research notes, design plan, project foundation | |
| 25 Dec | Claude Code: login and roles (plan, audit of the plan, code, tests, docs) | Asked for an audit of the plan before approving it; chose to publish the demo admin password |
| 25 Dec | Claude Code: tested the first two modules, compared login limiting options, fixed stalled-request handling | Questioned a login queue I had not asked for and kept it after comparing options; required a failing test before the fix |
| 25 Dec | Claude Code: deployment instructions, diagnosed a failed first deploy, checked the live service | Created the Render services myself and fixed the database address |
| 25 Dec | Claude Code: orders and state machine (plan, self-review of the plan, tests, code, docs) | Reviewed the plan over several rounds; decided the duplicate-request answers, who may cancel, and to keep client prices as a known limit; asked for proof against a real database, and had the three left-out delivery aliases added |
| 25 Dec | Claude Code: probed the orders module over real HTTP, fixed five of the problems found | Told it not to trust its own earlier report; chose what to fix, kept unknown fields accepted, and asked what a timeout after a commit does, with proof |
| 25 Dec | Claude Code: stress runs with database checks, and a second review by a fresh agent that broke guards on purpose | Asked for both; picked which problems to fix, which to put in the backlog, and to raise the limits without overflow |
| 25 Dec | Claude Code: payment webhook (plan, two adversarial reviews of the plan, tests, code, a parallel load check, docs) | Had the plan attacked before approving it; asked for the order of checks to match the table, a `duplicate` flag, and tests for public routes, header forms, one id on two orders and 20 parallel payments on a small CPU |
| 25 Dec | Claude Code: rider locations (plan, audits of the plan, tests, code, a real-HTTP run, docs) | Had the plan audited twice and cut rider reassignment and an admin endpoint; asked whether a failed database write leaves a rider offline, which a test showed it did |
| 25 Dec | Claude Code: hostile test of rider locations, a stuck-rider check, then dispatch (tests, code, simulator, docs) | Asked for both checks; put the minor findings in the backlog; had the stuck rider fixed and a rider with no database row skipped by dispatch |
| 25 Dec | Claude Code: live tracking and ETA (plan, two audits of the plan, tests, code, guards removed one at a time, docs) | Had the plan audited twice before approving it: that found merged status messages, a lost final message and a zero ETA before any code; approved showing an estimate before a rider is assigned |
| 26 Dec | Claude Code: AI support (plan, a check of its sources and loopholes, tests, code, guards removed one at a time, docs) | Set the goal (never untrue, no one else's data, answers with the model down); had the plan's sources and loopholes checked before approving it; approved server-written answers |
| 26 Dec | Claude Code: audit of AI support with a second agent that had not written it, fixes, real-model and live checks | Told it not to trust its own report and picked what to fix; added the model key myself; the real model showed a refund request being dropped, which it had said was covered |
| 26 Dec | Claude Code: rate limiting (plan, tests, code, docs, live checks) | Chose rate limiting as the one bonus, with the plan approved before any code |
| 26 Dec | Claude Code: a fresh agent tested the live app from outside, guards were removed one at a time, then six fixes, each with a failing test first | Asked for it; picked which problems to fix and which to list as limits |

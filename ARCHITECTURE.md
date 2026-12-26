# Architecture

One Node service: API, dispatch worker, SSE streams and timers run in the same process. Code is in `src/modules/<name>/`, one folder per part.

Built so far: auth with roles, orders, payments, rider locations, dispatch, live tracking, AI support and rate limiting.

**Contents:** [Diagrams](#diagrams) · [Life of an order](#life-of-an-order) · [Data model](#data-model) · [Three questions](#three-questions) · [How each part works](#how-each-part-works) · [Trade-offs](#trade-offs) · [Failure modes](#failure-modes) · [Security](#security) · [Measurements](#measurements) · [What I would do next](#what-i-would-do-next)

## Diagrams

```mermaid
flowchart LR
  C[Customer, restaurant, rider, admin] -->|HTTP| API
  subgraph Service[One Node process]
    API
    W[Dispatch worker]
    S[SSE streams]
  end
  API --> PG[(Postgres: orders, offers, users)]
  API --> R[(Redis: positions, queue, pub/sub, rate limits)]
  R -->|queue job| W
  W --> PG
  W --> R
  R -->|pub/sub| S
  PG -->|refresh every 10 s| S
  S -->|events| C
  API -->|support questions only| LLM[LLM provider]
```

Order states, and who may move an order:

```mermaid
stateDiagram-v2
  [*] --> PLACED: customer
  PLACED --> ACCEPTED: restaurant, only if paid
  ACCEPTED --> READY: restaurant
  READY --> PICKED_UP: assigned rider
  PICKED_UP --> DELIVERED: assigned rider
  PLACED --> CANCELLED: customer, restaurant, admin
  ACCEPTED --> CANCELLED: restaurant, admin
  READY --> CANCELLED: restaurant, admin
  PICKED_UP --> CANCELLED: admin
  DELIVERED --> [*]
  CANCELLED --> [*]
```

Payment and rider assignment are separate fields (`payment_status`, `rider_id`), not states.

## Life of an order

"Lock order" means `SELECT ... FOR NO KEY UPDATE` on that order's row, held until commit. Locks are always taken in this sequence: order, rider, offer.

```mermaid
sequenceDiagram
  participant C as Customer
  participant M as Restaurant
  participant P as Payment provider
  participant A as API
  participant W as Worker
  participant DB as Postgres
  participant D as Rider
  C->>A: POST /api/orders with Idempotency-Key
  Note over A,DB: Transaction: advisory lock on customer and key,<br/>insert order, event and stored answer
  A-->>C: 201
  P->>A: signed webhook
  Note over A,DB: Transaction: lock order, check amount,<br/>insert payment event (unique id), mark PAID
  M->>A: ACCEPTED, later READY
  Note over A,DB: Transaction each: lock order, check transition,<br/>update status, insert event
  A->>W: after commit: queue "look again"
  Note over W,DB: offer_order(), one transaction:<br/>lock order (SKIP LOCKED), take a rider slot (load + 1),<br/>insert PENDING offer that expires in 30 s
  D->>A: GET offers, then POST accept
  Note over A,DB: Transaction: lock order, read offer again,<br/>accept only if not expired, set rider_id
  D->>A: PICKED_UP
  Note over A,DB: Transaction: lock order, check, update
  D->>A: DELIVERED
  Note over A,DB: Transaction: lock order, update, lock rider,<br/>complete offer, load - 1
```

After a commit that changes the order, its SSE streams get a message.

## Data model

Postgres holds everything that must survive. Redis can be emptied without losing an order. Schema: `migrations/001_init.sql`; `002_offer_order.sql` adds the function that makes an offer.

```mermaid
erDiagram
  users ||--o| restaurants : "is a"
  users ||--o| riders : "is a"
  users ||--o{ orders : places
  users ||--o{ idempotency_keys : sends
  restaurants ||--o{ orders : receives
  riders |o--o{ orders : carries
  riders ||--o{ offers : gets
  orders ||--o{ offers : has
  orders ||--o{ order_events : records
  orders ||--o| idempotency_keys : "created by"
  orders ||--o{ payment_events : "paid by"
```

| Table | Key columns | Constraints |
|---|---|---|
| `users` | `id`, `role`, `email`, `password_hash` | role is one of four; email unique. Test actors have no email or password |
| `restaurants` | `id` (a user), `lat`, `lng` | coordinates within Redis GEO limits |
| `riders` | `id` (a user), `capacity`, `load`, `is_online`, `offline_since` | capacity 1 to 20; `0 <= load <= capacity` |
| `orders` | `id`, `customer_id`, `restaurant_id`, `rider_id`, `status`, `payment_status`, `total`, `items`, `delivery_lat`, `delivery_lng`, `version`, one time per step, `cancel_reason` | valid status; total > 0; `paid_before_accept`; `rider_from_pickup` (no pickup without a rider) |
| `offers` | `id`, `order_id`, `rider_id`, `status`, `expires_at`, `responded_at` | valid status; one PENDING and one ACCEPTED per order |
| `idempotency_keys` | `customer_id`, `idem_key`, `request_hash`, `order_id`, `response` | primary key (customer, key); key 1 to 200 characters |
| `order_events` | `order_id`, `type`, `from_status`, `to_status`, `actor_id`, `meta`, `at` | history of each order |
| `payment_events` | `event_id`, `order_id`, `amount` | primary key `event_id`: one effect per event |

`load` counts accepted orders plus pending offers, so an unanswered offer already holds a slot.

Indexes beyond primary keys:

| Index | On | Why |
|---|---|---|
| `users_email_key` (unique) | `email` | login |
| `offers_one_pending` (unique, partial) | `order_id` where PENDING | never two live offers for an order |
| `offers_one_accepted` (unique, partial) | `order_id` where ACCEPTED | never two riders for an order |
| `offers_rider_pending` (partial) | `rider_id` where PENDING | the rider's offer list, polled often |
| `offers_due` (partial) | `expires_at` where PENDING | the 1 s timer finds lapsed offers |
| `offers_history` | `order_id, rider_id, created_at` | who was already offered this order |
| `orders_waiting` (partial) | `ready_at` where READY and no rider | orders to dispatch, oldest first |
| `orders_rider_open` (partial) | `rider_id` where READY or PICKED_UP | a rider's other stops, for the ETA |
| `orders_customer` | `customer_id, created_at DESC` | support finds the customer's orders |
| `orders_restaurant` | `restaurant_id` | **no current query uses it**; it could be dropped |
| `order_events_by_order` | `order_id, id` | has dispatch stopped for this order |

## Three questions

### How is double assignment prevented?

1. Every change to an order's offers or rider locks the order row first, so changes take turns.
2. The offer is made inside one database function, `offer_order`. It takes the slot with `UPDATE riders SET load = load + 1 WHERE id = ... AND load < capacity`, so two orders cannot both get the last slot.
3. Accept sets the rider only `WHERE status = 'READY' AND rider_id IS NULL`.
4. If the code were wrong, the database still refuses: two unique partial indexes on `offers` and the check on `load`.

Proof: `test/dispatch-races.test.ts`. 20 accepts of one offer at once gave 20 answers of 200, one accepted offer and load 1. The simulator runs found no double assignment. The live load run judged this from API answers only, without querying the database.

### What happens when a rider accepts after the timeout?

The answer is 409 `OFFER_EXPIRED` and nothing changes. Accept locks the order, reads the offer again, and marks it accepted only `WHERE status = 'PENDING' AND expires_at > clock_timestamp()`, using the database clock. So it is refused even if the 1 s timer has not run yet.

The timer marks the offer EXPIRED and frees the slot, and the order goes to the next rider not yet offered it. When all have been, the one offered longest ago gets it again after a 30 s rest.

Measured: an accept 31.5 s after the offer got 409; with only one rider, the same rider got a new offer about 30 s later.

### How do location writes scale?

A ping writes to Redis only, overwriting the rider's last position. Postgres is written only when a rider comes online or goes offline.

One repeat ping, counted with `MONITOR`:

| Step | Commands |
|---|---|
| Rate limit: one Lua script | 1 sent (`EVALSHA`), 4 run inside it (`TIME`, `HMGET`, `HSET`, `PEXPIRE`) |
| Save the position | 6: `MULTI`, `GEOADD`, `ZADD`, `SISMEMBER`, `PUBLISH`, `EXEC` |

So 7 commands sent in 2 round trips, 11 run by Redis. Postgres statements caused by the ping: none.

100 riders pinging every 5 s are 20 pings a second. 10,000 riders are 2,000, which I ran on a laptop (26 Dec, one app process, no CPU limit, local Redis and Postgres, riders already online and all at one point):

| 2,000 pings a second for 60 s | Result |
|---|---|
| Answered 200 | 120,000 of 120,000 |
| Latency | p50 1.6 ms, p95 2.3 ms, p99 4.2 ms |
| Redis commands | 21,999 a second |
| App CPU | 0.34 of a core, more than the free instance's 0.1 |

On the live free instance (25 Dec, network included, before rate limiting and `PUBLISH` were added): 20 pings/s for 60 s, 1,200 of 1,200 ok, p50 238 ms, p95 1,047 ms; 60 pings/s for 30 s, 1,800 of 1,800 ok, p50 148 ms, p95 484 ms.

Past one server: the API keeps no rider state, so copies can be added (two copies were run locally, not load tested). Every copy would run its own offline sweep, which should become one job. There is one geo index for everyone; a second Redis would need keys split by city, and riders have no city today.

## How each part works

### Orders

One table in `orders/transitions.ts` says which role may move an order from which status, and only `changeStatus` writes the status. Sending the current status again is 409 `ILLEGAL_TRANSITION`. Delivering or cancelling frees the rider's slot. A cancelled paid order is not refunded (payments are a mock).

The brief gives no order body, so only `restaurant_id` (or `restaurantId`) is required.

| Field | Default | Accepted |
|---|---|---|
| `items` | one item with the defaults below | 1 to 100 items |
| `items[].name` | `"Item"` | 1 to 100 characters |
| `items[].price` | `100` | whole number, 1 to 10,000,000 |
| `items[].qty` or `quantity` | `1` | whole number, 1 to 1,000 |
| `delivery_location`, `dropoff`, `location`, `deliveryLocation`, `delivery`, `customer_location`, or `lat`/`lng` in the body | the restaurant | `lat`/`latitude` and `lng`/`longitude`/`lon` |
| `total` | sum of price × quantity | used only when `items` is left out |

If two delivery fields disagree, the first in that order that is not `{}` wins. Unknown fields are ignored, so a misspelled one gives a 201 with defaults.

**Repeats.** `Idempotency-Key` is required and belongs to one customer. The same key and body returns the stored first 201. A different body is 422. While the first is still running it is 409. A refused request can be retried as new. After a 503, resend with the same key: you get the order already made, or it is made now.

### Payments

`X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. The signature is checked over the raw bytes, in constant time, before anything is parsed. `t` may differ from the server clock by 300 s.

Then one transaction: lock the order, check the amount equals the total, record the event id, mark the order paid. A payment does not move the status; the restaurant still accepts. A refused event is not recorded, so a corrected one works under the same id. To pay an order on a running server: `node scripts/pay.ts <url> <order-id>` with `WEBHOOK_SECRET` set.

### Rider locations

Redis holds `riders:geo` (position), `riders:seen` (time of last ping) and `riders:online` (riders Postgres has been told about). A rider joins `riders:online` only after the database write succeeds, so a failed write is retried at the next ping. Every 2 s a sweep marks riders silent for 60 s offline. Dispatch does not depend on it: a search drops anyone silent for 60 s by itself. Latitude is limited to ±85.05112878, the Redis GEO limit.

### Dispatch

The BullMQ queue has one kind of job, "look at the waiting orders", so losing Redis loses no work. It is queued after READY, delivery, cancel or a rider coming online, and by a timer every 2 s if orders are waiting. A pass takes orders oldest first and offers each to the nearest rider within 5 km who has a free slot. An order READY for more than 15 minutes is no longer offered.

### Live tracking

SSE, because data only flows from server to client: it is a plain GET, so auth and errors work as on other routes and `curl -N` can test it. `EventSource` cannot set a header, so this route also takes `?token=`.

Each message is unnamed, with `id` set to the order version and `data` holding `type` (`snapshot`, `status`, `location`, `eta`), `order_id`, `status`, `payment_status`, `rider_id`, `rider_location`, `eta_seconds`, `eta_basis`, `stale`, `version`. A comment is sent every 15 s. The stream closes after `DELIVERED` or `CANCELLED`. A reconnect gets the current state, not the missed messages. At most 5 streams per order per caller and 1,000 in all.

The server subscribes before it reads the order, so a change in between is not lost. Older versions are dropped. A refresh every 10 s (two queries for all streams) repairs lost pub/sub messages.

The ETA is rough: straight lines at 20 km/h, 10 minutes of preparation, and 5 minutes to reach the restaurant while nobody is assigned. It is `null` when the rider has been silent for 60 s or the search has stopped, and `stale` is true after 15 s without a position.

### AI support

```
question -> pick the order (code) -> owner check (SQL) -> model picks a tool -> read facts -> server writes the answer
                                                          unavailable -> word list
```

The model gets the question and four tools: `get_order_status`, `get_order_timeline`, `classify_delay`, `cannot_help`. Only the tool name (and a topic) is kept. The model never sees the order and its text never reaches the caller, so it cannot invent a status. Item names and cancel reasons are not read, so typed text cannot be repeated.

Without `order_id` the caller's open order from the last 24 hours is used; with several, the newest three are answered. Questions can be English, Hindi or Hinglish. Delay reasons are fixed rules over order times: `PAYMENT_PENDING`, `RESTAURANT_SLOW`, `OFFERS_TIMED_OUT`, `NO_RIDER_AVAILABLE`, `RIDER_EN_ROUTE_DELAY`, else `ON_TIME`. `GET /api/admin/delays` lists late orders.

Model limits: 4 s timeout, no retry, 30 s pause after 3 provider failures, wait on 429, 5 minutes off on a refused key, 2 calls at once and 8 a minute in all, 5 model-backed questions per user per minute. Above 30 questions a minute a user gets 429.

### Rate limits

| Route | Per | Burst | Refill |
|---|---|---|---|
| `POST /api/orders` | customer | 600 | 10 a second |
| `POST /api/riders/:id/location` | rider | 60 | 5 a second |
| `POST /api/auth/login` | IP (IPv6: its /64) | 30 | 1 every 5 s |

A token bucket in one Lua script, so parallel requests cannot take the same token. Over the limit: 429 with `Retry-After`. If Redis does not answer in 100 ms the request is allowed. The order limit is high on purpose: the load test may send all 300 orders from one customer. The login limit is on only when `CLIENT_IP_HEADER` names the header your proxy sets.

## Who may call what

One check runs on every request. A route states `'public'` or a list of roles; a route that states nothing is refused. Routes with an id also check that the object belongs to the caller.

| Route | Who |
|---|---|
| `GET /health`, `/health/ready`, `/docs` | public |
| `POST /api/auth/login` | public |
| `POST /api/eval/actors` | public, only when `ENABLE_EVAL_HOOKS=true` |
| `POST /api/payments/webhook` | public, verified by signature |
| `POST /api/orders` | customer |
| `GET /api/orders/:id` | its customer, restaurant, assigned or offered rider; admin |
| `POST /api/orders/:id/status` | restaurant, assigned rider, customer (own order), admin (cancel) |
| `GET /api/orders/:id/track` | the order's customer, admin |
| `POST /api/riders/:id/location` | that rider |
| `GET /api/riders/:id/offers` | that rider, admin |
| `POST /api/riders/:id/offers/:offerId/accept` | that rider |
| `POST /api/support/ask` | customer (own order), admin |
| `GET /api/admin/delays` | admin |

## Trade-offs

| Decision | Picked | Rejected | Why | Cost |
|---|---|---|---|---|
| Where the rules are enforced | row locks, unique indexes, checks in Postgres | a lock in Redis or in memory | holds with two servers and after a crash | every offer is a database write |
| What the queue carries | "look again" | one job per order, a delayed job per offer | nothing to rebuild if Redis loses data | every pass reads all waiting orders |
| Offer timeout | stored expiry plus a 1 s timer | a timer per offer in memory | survives restarts | slot freed up to about 1 s late |
| Positions | latest only, in Redis | every ping in Postgres | pings stay off the database | no route history |
| Live updates | SSE | WebSocket | one direction only | a browser needs `?token=` |
| Messages between parts | Redis pub/sub plus a refresh | a durable stream with replay | simple; a loss is repaired in 10 s | missed messages are not replayed |
| Support | model picks a lookup, server writes | model writes the answer from tool results | cannot invent facts; one call, not two | answers read like templates, one lookup per question |
| Payment webhook | applied inside the request | queued | one small write, result visible at once | a burst waits on the database pool |
| Repeated payment event | 200, no effect | an error | providers resend when they miss an answer | a replay within 300 s is not flagged |
| Idempotency | hash of the whole body, stored answer | comparing parsed fields; waiting for the first | "different body" means what it says; no connection held while waiting | respelling a field gets 422; the replay can show an old status |
| Accepted order | never reassigned | reassign when the rider goes silent | the food may already be with them | a vanished rider's order needs a person |
| Rate limiter when Redis is down | allow | refuse | a limiter must not fail an order or ping | no limit during the outage |
| Login tokens | JWT HS256, 7 days | sessions, refresh tokens | riders ping often, no lookup per request | no revocation |
| Migrations | own runner at startup | a migration tool, a release job | few files; the free plan has no one-off jobs | no down migrations |

## Failure modes

Tested on 26 Dec on a laptop by stopping containers, killing the server, and using a stand-in model. Outages lasted seconds. None of this was tried on the live host.

| Failure | What the user sees | Recovery |
|---|---|---|
| Redis down | Orders, payment, status changes and accepting an existing offer work. Pings get 503. No new offers. Support answers. Open streams stay and get changes from the 10 s refresh; new streams have no position. `/health/ready` 503 | Pings work about 2 s after Redis returns; waiting orders are offered |
| Redis data wiped | Nothing fails; positions are missing until each rider's next ping | Next ping; offers continue |
| Postgres down | 503 on order, webhook, offers, support and new streams. `/health` 200, `/health/ready` 503. Pings from riders already online get 200. Open streams stay open | Ready again about 0.5 s after Postgres; the same create with the same key works |
| Server killed (the worker is in the same process) | Requests fail until restart; streams drop | A pending offer is still there and can be accepted; a READY order is offered after restart |
| Restart in the middle of an order | With `SIGTERM`, streams are closed and clients reconnect | Order, rider and offer are in Postgres; pickup and delivery worked after restart |
| Offer lapses while the server is down | Accept gets 409 `OFFER_EXPIRED` | Offered again after the 30 s rest |
| Model unreachable, 500, 429 or slow | 200 with `source: "template"`; a slow model adds 4 s | Paused after 3 failures or a 429, then tried again |
| Late webhook (signed over 300 s ago) | 401 `INVALID_SIGNATURE` | Provider signs again with a current time |
| Repeated webhook | 200 `duplicate: true`; 20 copies at once gave 20 × 200, 19 of them duplicate | Nothing to do |
| Payment for a cancelled order | 409 `ORDER_CANCELLED` | Not stored, only logged; no refund |

**Not tested:** outages longer than a minute; an outage or redeploy on the live host; a real provider quota running out; a worker that hangs without crashing; a network split between two servers.

## Security

- **Auth:** JWT (HS256 only, 7 days, `exp` required). Passwords are Argon2id. Routes are closed unless they declare who may call them. Ownership is checked per object.
- **Signature:** HMAC-SHA256 over the raw body, constant-time compare, 300 s window, event id stored once.
- **Rate limits:** order creation, pings, login (table above). Only 2 password checks run at once, 20 wait.
- **Secrets:** environment variables only. Settings errors name the variable, never the value. Logs redact `Authorization`, `X-Signature`, passwords, API keys and the stream's `?token=`. A search of the git history for secret and token patterns found only dummy test secrets.
- **Input:** validated on every route, bodies capped at 64 KiB, SQL is parameterised.

**Known gaps**

| Gap | Effect |
|---|---|
| The demo admin password is public | anyone can sign in on the live demo, read any order and cancel it |
| The test hook is on for the live demo | anyone can create actors, up to 1,100 per call, with no limit on calls; test riders can receive real offers |
| No token revocation | a leaked token works for up to 7 days |
| Customer sets item prices | there is no menu, so a customer can choose the total |
| Rider positions are trusted | a rider can report any place |
| Only three routes are rate limited | reads, status changes, streams and the test hook are not |
| Login limit is per IP only | a guesser with many addresses is slowed only by the password-check cap |
| A login flood can delay real logins | at 0.1 CPU, 0 of 12 correct logins succeeded under 40 wrong-password loops (25 Dec, before the IP limit) |
| `?token=` is in the URL | a proxy in front of us may log it |
| A deleted user's token still passes | placing an order with it gets 500 |

**Other limits**

- A rider who accepts and then disappears keeps the order; the restaurant (before pickup) or admin can cancel.
- A browser's `EventSource` gives up for good on a 503, for example while the database is away.
- No list of orders, so a rider app that restarts cannot find its accepted order.
- An order past the 15 minute limit is never offered again, and the payment is kept.
- With two orders, both customers see the rider's position; the other address is not sent.
- Items as plain strings, decimal prices and positions sent as text are refused with 400.
- Idempotency keys never expire.

## Measurements

The location ping numbers are under [Three questions](#how-do-location-writes-scale). Each row is one run.

| What | Where | Result |
|---|---|---|
| 300 orders, 100 riders, 26 Dec | local, no CPU limit | all delivered in 148 s; offer seen p50 0.49 s, p95 0.94 s, worst 1.0 s |
| 300 orders, 100 riders, 26 Dec | live free instance | all delivered in 161 s; p50 0.85 s, p95 1.51 s, worst 2.16 s; no failed requests |
| Streams during that live run | live | 198 open at the peak; all 300 saw `DELIVERED` |
| 300 orders, 25 and 26 Dec | local, server held to 0.1 CPU | p95 75 to 83 s. Likely measured on battery: on charger the same limit gave p95 about 1.0 s. Not proven |

The live and 0.1 CPU numbers were recorded earlier and not rerun for this document.

## What I would do next

1. Keep the live service awake (a pinger or a paid instance): after 17 idle minutes the first request took 18.3 s.
2. Reassign an order when its rider goes silent before pickup.
3. Add order lists per role, and a way to re-offer or refund an order dispatch gave up on.
4. Close the demo gaps: private admin, test hook off, prices from a server-side menu, token revocation.
5. Measure the database itself under load, and add metrics for offer wait and queue length.
6. At city scale: dispatch per area instead of one pass over everything, Redis keys by city, the offline sweep as a single job, several servers load tested.
7. Road distance and traffic for the ETA, then batching and surge.

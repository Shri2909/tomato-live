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

## API so far

| Endpoint | What it does |
|---|---|
| `POST /api/auth/login` | `{"email","password"}` → `{"token","user":{"id","role"}}` |
| `POST /api/eval/actors` | Test hook, see below |
| `POST /api/orders` | Place an order (customer, with `Idempotency-Key`), see Orders |
| `GET /api/orders/:id` | Read it: its customer, restaurant, assigned rider, or admin |
| `POST /api/orders/:id/status` | `{"status","reason"?}`: move the order on, or cancel it |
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
| `delivery_location` (or `dropoff`, `location`) | the restaurant's position | both `lat`/`latitude` and `lng`/`longitude`/`lon` |

The fields above are checked when sent (400 if wrong, including text that holds a NUL or half an emoji). Unknown and misspelled fields are not checked, only ignored (see Known limits). `dropoff` and `location` are read only when `delivery_location` is missing or `{}`. The server computes `total` as the sum of price × quantity, so a `total` in the request is ignored. A total above 2,147,483,647, the most the database column holds, is refused with 400.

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

Payments and dispatch are not built yet, so on a running server an order cannot be paid or given a rider: it can be placed, read and cancelled. The later steps are covered by tests that set payment and rider in the database.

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

New riders are offline until they send a location.

## Feature status
| Area | Status |
|---|---|
| Foundation: config, errors, logging, docs, health, migrations | deployed |
| Auth and roles: login, four roles, routes closed by default, seeded accounts, test hook | deployed |
| Orders and status changes: no duplicates, legal changes only | deployed |
| Locations, dispatch, tracking, payments, AI support | not started |

## Known limits
- **A login flood can lock out real users.** Password checks are deliberately slow, and only 2 run at once with 20 waiting; beyond that login answers 429. There is no per-IP or per-account limit, because either could lock out legitimate users who share an address or a demo account. Other endpoints do not use this queue, but a flood still uses CPU they need.
- **The customer sets the prices.** There is no menu, so item prices come from the request and a customer can choose their own total. A real system would look prices up on the server.
- **Misspelled fields are accepted.** The brief gives no order body, so unknown fields are ignored rather than refused. `"item"` for `"items"`, or `"Price"` for `"price"`, gives a 201 with the defaults, and `"address"` delivers to the restaurant. Check `total` and `delivery_location` in the answer.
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

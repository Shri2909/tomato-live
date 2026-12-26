# Architecture

One deployable Node service: API, dispatch worker and sweeper in one process. Built so far: the foundation, login with roles, orders with their status changes, the payment webhook, rider locations, dispatch, live tracking, AI support and rate limiting.

## Diagram

```mermaid
flowchart LR
  Client -->|HTTP, SSE| API
  API --> Postgres
  API --> Redis
  Redis --> Worker[Dispatch worker]
  Worker --> Postgres
```

## Data model

Postgres holds everything that must survive; Redis is treated as disposable. Defined in `migrations/001_init.sql`, which already has the tables for dispatch and payments.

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

| Table | Key columns |
|---|---|
| `users` | `id`, `role`, `email`, `password_hash` (empty for test actors) |
| `restaurants` | `id` (a user), `lat`, `lng` |
| `riders` | `id` (a user), `capacity`, `load`, `is_online`, `offline_since` |
| `orders` | `id`, `customer_id`, `restaurant_id`, `rider_id`, `status`, `payment_status`, `total`, `items`, `delivery_lat`, `delivery_lng`, `version`, a time per step, `cancel_reason` |
| `offers` | `id`, `order_id`, `rider_id`, `status`, `expires_at`, `responded_at` |
| `idempotency_keys` | (`customer_id`, `idem_key`), `request_hash`, `order_id`, `response` |
| `order_events` | `order_id`, `type`, `from_status`, `to_status`, `actor_id`, `meta`, `at` |
| `payment_events` | `event_id`, `order_id`, `amount` |

Rules the database itself enforces:

| Rule | How |
|---|---|
| Nothing is accepted before it is paid | check on `orders` |
| No pickup or delivery without a rider | check on `orders` |
| A rider's load stays between 0 and capacity (1 to 20) | checks on `riders` |
| At most one pending and one accepted offer per order | partial unique indexes on `offers` |
| One stored answer per customer and key | primary key of `idempotency_keys` |
| One effect per payment event | primary key of `payment_events` |

The database does not stop an offer on a finished order: whatever creates offers must lock the order row and check its status first.

## Who may call what

One check runs on every request. A route states `'public'` or a list of roles; a route that states nothing is refused to everyone. The role check is only the first half: a route that takes an id must also check that the object belongs to the caller.

| Route | Who | Status |
|---|---|---|
| `GET /health`, `/health/ready`, `/docs` | public | built |
| `POST /api/auth/login` | public | built |
| `POST /api/eval/actors` | public, only when the flag is on | built |
| `POST /api/payments/webhook` | public, verified by signature | built |
| `POST /api/orders` | customer | built |
| `GET /api/orders/:id` | its customer, restaurant, assigned or offered rider; admin | built |
| `POST /api/orders/:id/status` | restaurant, rider, customer (own order), admin (cancel) | built |
| `POST /api/riders/:id/location` | that rider | built |
| `POST /api/riders/:id/offers/:offerId/accept` | that rider | built |
| `GET /api/riders/:id/offers` | that rider, admin | built |
| `GET /api/orders/:id/track` | the order's customer, admin | built |
| `POST /api/support/ask` | customer (own order), admin | built |
| `GET /api/admin/delays` | admin | built |

## Orders

One table in code (`orders/transitions.ts`) says which role may move an order from which status; only `changeStatus` writes the status. Each change locks the order row, checks, updates only if the status is still the expected one, and records an event, all in one transaction. Locks are always taken in the order order → rider → offer.

Creating an order: return the stored answer if the key is known; otherwise take a transaction-level advisory lock on (customer, key), look again, and write the order, its event and the answer together. The table's primary key backs this up.

## Payments

The webhook's plugin takes every body as raw bytes, so the signature is checked over exactly what was sent; nothing is parsed until it passes. Then one transaction locks the order, checks the amount, looks up the event id, records it, marks the order paid and writes an order event. The order lock makes events for one order (and a cancel of it) take turns. Two orders hold different locks, so the primary key of `payment_events` settles who gets a shared event id.

## Rider locations

Redis holds `riders:geo` (latest position), `riders:seen` (time of the last ping) and `riders:online` (riders the database has been told about). A ping writes the first two in one MULTI. Only a rider not yet in `riders:online` costs a database write, and they join that set after the write succeeds, so a failed write is tried again at the next ping.

Every 2 s the sweep finds riders silent for 60 s, marks them offline in Postgres, then removes them from Redis in one script that spares anyone who has pinged meanwhile. The database goes first so that a failed write leaves them listed for the next sweep. Eligibility for an order never depends on the sweep: a search drops anyone older than 60 s by itself.

**How location writes scale.** A ping is 5 Redis commands (`MULTI`, `GEOADD`, `ZADD`, `SISMEMBER`, `EXEC`) and no Postgres write while the rider stays online. 100 riders pinging every 5 s are 20 pings a second.

| Measured, 25 Dec | Result |
|---|---|
| Live free instance, 100 riders, 20 pings/s for 60 s | 1,200 of 1,200 answered 200; p50 238 ms, p95 1,047 ms |
| Live free instance, 100 riders, 60 pings/s for 30 s | 1,800 of 1,800 answered 200; p50 148 ms, p95 484 ms |
| Laptop, server held to 0.1 CPU and 512 MB, 120 pings/s for 10 s | 1,200 of 1,200 answered 200; p95 1.3 s |

The live times include the network from the machine that sent them. None of this shows the limit of the design, only that the brief's load fits.

At 10,000 riders (arithmetic, not measured): 2,000 pings and 10,000 Redis commands a second.

- **API:** it keeps no rider state, so more copies can take pings. Running several copies has not been load tested.
- **Sweep:** every copy runs its own, every 2 s, reading all online riders each time, and each takes at most 500 silent riders per sweep. With many copies it should become one job.
- **Redis:** there is one geo index for everyone. A second Redis would need keys split by city, and riders would need a city; neither exists today.

## Dispatch

Postgres holds every order, offer and deadline. The BullMQ queue carries one kind of job, "look at the waiting orders", so losing Redis loses nothing.

```mermaid
flowchart LR
  R[READY, delivery, cancel, rider online] -- after commit --> Q[queue: one pass running, one waiting]
  T[1 s timer: expire offers, find waiting orders] --> Q
  Q --> W[worker: oldest order first]
  W --> G[Redis GEO: riders near the restaurant]
  W --> P[(Postgres: lock order, take a slot, insert offer)]
```

| Question | What stops it |
|---|---|
| Two riders for one order? | Every change to an order's offers first locks the order row. Partial unique indexes allow one pending and one accepted offer per order |
| A rider over capacity? | The slot is taken by `load = load + 1 WHERE load < capacity` when the offer is made, and a check constraint backs it |
| Accept after 30 s? | The offer stores its expiry; accept compares it with the database clock after getting the lock |
| A slot freed twice? | Only a call that changes an offer from pending (or accepted) frees it |

Locks are taken in the order order → rider → offer. The pass skips an order someone else has locked instead of waiting for it.

## Live tracking

SSE, not WebSocket: data only flows from server to customer. It is an ordinary HTTP GET, so auth, the ownership check and the error format work unchanged, `curl -N` can test it, and a browser reconnects by itself.

```mermaid
flowchart LR
  C[status, accept, payment] -- after commit: the change itself --> O[Redis channel order:id]
  P[rider ping, same round trip] --> R[Redis channel rider:id]
  O --> H[hub: one queue per stream]
  R --> H
  T[every 10 s: 2 queries for all streams] --> H
  H --> S[SSE stream]
```

| Question | Answer |
|---|---|
| A change between subscribing and reading? | Subscribe first; messages wait in the stream's queue until the snapshot is sent |
| Two changes close together? | The message carries the change itself, so nothing is re-read and none are merged |
| Out of order? | A version not above the last sent is dropped; so is a position older than the last |
| A lost message (Redis pub/sub does not keep them)? | The 10 s refresh reads the database and sends what changed |
| Cost of a ping? | One `PUBLISH` inside the same MULTI, and no database read: a stream listens to its rider's channel |
| Redis away? | The stream still opens from the database, without a position |
| Shutdown? | Streams are ended; clients reconnect |

## AI support

```
question -> pick the order (code) -> owner check (SQL) -> model picks a tool -> read facts -> render (code)
                                                          fails or unavailable -> word list
```

- One model call, `tool_choice: required`; the tool result is not sent back, and only the first usable call is run. The cost: answers read like templates. The gain: no model text can reach the caller, and one call instead of two against a small free quota.
- `src/modules/support/`: `llm.ts` (call and guards), `repo.ts` (facts; ownership in the `WHERE`), `delay.ts` and `render.ts` (pure), `service.ts`, `routes.ts`.
- Item names and cancel reasons are never read by this module, so text someone typed cannot be repeated or obeyed.
- No database connection is held while waiting for the model.
- Guards on the model: 4 s timeout, no retry, 30 s pause after 3 failures, wait on 429 until `retry-after`, 5 min off on a refused key or model, 2 at once, 8 a minute.

## Trade-offs so far

| Decision | Why | Cost |
|---|---|---|
| A repeat that arrives while the first is running gets 409, not a wait | It holds no database connection while waiting | The caller has to send it again |
| A retry must send the same body: the hash covers every field, ignored ones too | "Different body" then means what it says | Respelling a field or writing out a default is refused with 422 |
| Queries give up after 7 s on the app's side | The database's own timeouts cannot fire if it stops answering | A 503 may come after the work was done; creation is safe to repeat |
| The stored answer is replayed as it was | A repeat means the same request, so it gets the same answer | It can show an older status |
| Migrations run at startup | The host's free plan has no one-off jobs or shell | Slightly slower boot; instances wait on a lock |
| `/health` does no I/O | A database blip should not make the host restart the service | Dependency state is only on `/health/ready` |
| Request clients to Redis fail fast | A request must not hang while Redis is away | Brief 503 errors during a Redis outage |
| One "pass" job, not one job per order or a delayed job per offer | Nothing to rebuild after Redis loses data; repeat triggers collapse | Every pass reads all waiting orders |
| No reassignment of an accepted order | The food may already be with the rider | A vanished rider's order waits for a person |
| Own short migration runner | Few files, easy to explain | No down migrations |
| Passwords use Argon2id from `node:crypto` | OWASP's first choice, with no extra package | Needs Node 24.7 or later |
| Tokens are HS256 and last 7 days, with no revocation or refresh | One service issues and checks them; long test runs must not expire | A leaked token works until it expires |
| No user lookup when checking a token | Riders ping often | A deleted user's token still passes; queries are scoped to the id |
| At most 2 password checks run at once, 20 wait, the rest get 429 | A flood of logins must not starve other requests | A flood can also delay real logins |
| Callers get 10 s to send a request; shutdown cuts what is still open after 5 s | A stalled caller must not hold a connection or block a deploy | A very slow upload, or a long stream at shutdown, is cut |
| Live messages over Redis pub/sub, with no replay | One refresh repairs any loss, and a reconnect gets the current state | A client does not see what it missed while away |
| ETA from straight lines and fixed speed | No road or traffic data | Rough, and can jump when a rider is assigned |
| Latest position only, in Redis | 20 writes a second at 100 riders stay off Postgres | No route history; positions are lost with Redis and return within 5 s |
| Server time on pings, last to arrive wins | The brief gives no ping time, and a rider's clock cannot be trusted | A delayed ping can show an older position for up to 5 s |
| No account lockout; only login is limited per IP | A per-account limit would let anyone lock the demo accounts | A guesser with many addresses is slowed only by the cap |
| Token bucket in Redis, written by hand | The burst and the refill state the two needs directly, and every line can be explained; a fixed window lets through twice the limit at its edge | Our code to test, not a plugin's |
| The rate limiter allows the request when Redis cannot answer | A limiter must never be the reason an order or a ping fails | No limit while Redis is away |
| Order and ping limits are far above real use | The load test may send 300 orders from one customer | They stop runaway clients, not patient ones |
| The payment is applied inside the request, not queued | It is one small write, and the order shows as paid as soon as the answer arrives | A provider burst waits on the database pool |
| A repeated payment event answers 200, not an error | Providers resend when they miss an answer | A replay within 300 s is not reported as an attack |
| Refused payment events are not stored | A corrected event must work under the same id | Only the log shows them |

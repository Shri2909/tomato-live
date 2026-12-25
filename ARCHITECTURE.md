# Architecture

One deployable Node service: API, dispatch worker and sweeper in one process. Built so far: the foundation and login with roles.

## Diagram (target)

```mermaid
flowchart LR
  Client -->|HTTP, SSE| API
  API --> Postgres
  API --> Redis
  Redis --> Worker[Dispatch worker]
  Worker --> Postgres
```

## Data model

Defined in `migrations/`. Postgres holds everything that must survive; Redis is treated as disposable.

## Who may call what

One check runs on every request. A route states `'public'` or a list of roles; a route that states nothing is refused to everyone. The role check is only the first half: a route that takes an id must also check that the object belongs to the caller.

| Route | Who | Status |
|---|---|---|
| `GET /health`, `/health/ready`, `/docs` | public | built |
| `POST /api/auth/login` | public | built |
| `POST /api/eval/actors` | public, only when the flag is on | built |
| `POST /api/payments/webhook` | public, verified by signature | planned |
| `POST /api/orders` | customer | planned |
| `GET /api/orders/:id` | its customer, restaurant, assigned or offered rider; admin | planned |
| `POST /api/orders/:id/status` | restaurant, rider, customer (own order), admin (cancel) | planned |
| `POST /api/riders/:id/location`, accept offer | that rider | planned |
| `GET /api/riders/:id/offers` | that rider, admin | planned |
| `GET /api/orders/:id/track` | the order's customer, admin | planned |
| `POST /api/support/ask` | customer (own order), admin | planned |
| `GET /api/admin/*` | admin | planned |

## Trade-offs so far

| Decision | Why | Cost |
|---|---|---|
| Migrations run at startup | The host's free plan has no one-off jobs or shell | Slightly slower boot; instances wait on a lock |
| `/health` does no I/O | A database blip should not make the host restart the service | Dependency state is only on `/health/ready` |
| Request clients to Redis fail fast | A request must not hang while Redis is away | Brief 503 errors during a Redis outage |
| Own short migration runner | Few files, easy to explain | No down migrations |
| Passwords use Argon2id from `node:crypto` | OWASP's first choice, with no extra package | Needs Node 24.7 or later |
| Tokens are HS256 and last 7 days, with no revocation or refresh | One service issues and checks them; long test runs must not expire | A leaked token works until it expires |
| No user lookup when checking a token | Riders ping often | A deleted user's token still passes; queries are scoped to the id |
| At most 2 password checks run at once, 20 wait, the rest get 429 | A flood of logins must not starve other requests | A flood can also delay real logins |
| Callers get 10 s to send a request; shutdown cuts what is still open after 5 s | A stalled caller must not hold a connection or block a deploy | A very slow upload, or a long stream at shutdown, is cut |
| No account lockout or per-IP limit | Anyone could lock the demo accounts; graders share one IP | Guessing is slowed only by the cap, so long passwords matter |

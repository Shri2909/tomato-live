# Architecture

One deployable Node service: API, dispatch worker and sweeper in one process. Only the foundation is built so far.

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

## Trade-offs so far

| Decision | Why | Cost |
|---|---|---|
| Migrations run at startup | The host's free plan has no one-off jobs or shell | Slightly slower boot; instances wait on a lock |
| `/health` does no I/O | A database blip should not make the host restart the service | Dependency state is only on `/health/ready` |
| Request clients to Redis fail fast | A request must not hang while Redis is away | Brief 503 errors during a Redis outage |
| Own short migration runner | Few files, easy to explain | No down migrations |

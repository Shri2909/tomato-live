# Tomato Live

Order dispatch and live tracking backend.

## Setup
Needs Node 26 and Docker.

```bash
npm ci
cp .env.example .env              # then set JWT_SECRET and WEBHOOK_SECRET
docker compose up -d              # Postgres 18 and Valkey 8
npm run dev                       # http://localhost:3000, API docs at /docs
```

Database migrations run automatically at startup.

| Command | What it does |
|---|---|
| `npm test` | Unit and integration tests (integration tests start their own containers) |
| `npm run typecheck` | Type check source and tests |
| `npm run build` then `npm start` | Production build; `start` reads settings from the environment |

Endpoints so far: `GET /health` (process is up), `GET /health/ready` (database and Redis), `GET /docs`.

## Test logins
Added with the login module.

## Feature status
| Area | Status |
|---|---|
| Foundation: config, errors, logging, docs, health, migrations | done locally, not deployed |
| Auth and roles, orders, locations, dispatch, tracking, payments, AI support | not started |

## AI usage log
| Date | What AI did | What I checked or changed |
|---|---|---|
| 25 Dec | Claude Code: research notes, design plan, project foundation | |

# Tomato Live

Order dispatch and live tracking backend.

**Live:** https://tomato-live-9em7.onrender.com ([API docs](https://tomato-live-9em7.onrender.com/docs)), on Render's free plan, so the first request after a quiet period may be slow.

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
| `GET /health`, `/health/ready` | Process is up; database and Redis are reachable |
| `GET /docs` | OpenAPI UI (`/docs/json` for the document) |

Protected routes take `Authorization: Bearer <token>`. Tokens last 7 days. Every error looks like `{"error":{"code","message"}}`.

```bash
curl -s http://localhost:3000/api/auth/login -H 'content-type: application/json' \
  -d '{"email":"customer@tomato.test","password":"tomato-demo-customer-2026"}'
```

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
| Orders, locations, dispatch, tracking, payments, AI support | not started |

## Known limits
- **A login flood can lock out real users.** Password checks are deliberately slow, and only 2 run at once with 20 waiting; beyond that login answers 429. There is no per-IP or per-account limit, because either could lock out legitimate users who share an address or a demo account. Other endpoints do not use this queue, but a flood still uses CPU they need.

## AI usage log
| Date | What AI did | What I checked or changed |
|---|---|---|
| 25 Dec | Claude Code: research notes, design plan, project foundation | |
| 25 Dec | Claude Code: login and roles (plan, audit of the plan, code, tests, docs) | Asked for an audit of the plan before approving it; chose to publish the demo admin password |
| 25 Dec | Claude Code: tested the first two modules, compared login limiting options, fixed stalled-request handling | Questioned a login queue I had not asked for and kept it after comparing options; required a failing test before the fix |
| 25 Dec | Claude Code: deployment instructions, diagnosed a failed first deploy, checked the live service | Created the Render services myself and fixed the database address |

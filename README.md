# Tomato Live

Backend for food delivery: place and pay for an order, offer it to the nearest free rider, track it live.
Node and TypeScript on Fastify, with Postgres for orders and Redis for rider positions and the dispatch queue.
An order is never given to two riders, and a rider is never given more than their capacity.

- **Live:** https://tomato-live-9em7.onrender.com (Render free plan: it sleeps when idle, so the first request can take 20 s or fail with 502. Retry.)
- **API docs:** https://tomato-live-9em7.onrender.com/docs

How it works, trade-offs, failure modes and security: [ARCHITECTURE.md](ARCHITECTURE.md). Live tracking uses server-sent events (SSE), not WebSocket: `GET /api/orders/:id/track`.

## Setup

Needs Node 26, Docker with Compose, and `openssl`.

```bash
git clone https://github.com/Shri2909/tomato-live.git
cd tomato-live
npm ci
cp .env.example .env
cat >> .env <<EOF
JWT_SECRET=$(openssl rand -hex 32)
WEBHOOK_SECRET=whsec_local_$(openssl rand -hex 16)
ADMIN_PASSWORD=tomato-demo-admin-2026
EOF
docker compose up -d       # Postgres 18 on port 5433, Valkey 8 on port 6380
npm run dev                # http://localhost:3000, API docs at /docs
```

Migrations and demo accounts are created at startup. A "database not ready" warning on the first start is retried by itself. For the production build: `npm run build`, then `set -a; . ./.env; set +a; npm start`.

## Test logins

Demo accounts, public on purpose. The admin password is whatever `ADMIN_PASSWORD` is; the one below is used on the live demo.

| Role | Email | Password |
|---|---|---|
| customer | `customer@tomato.test` | `tomato-demo-customer-2026` |
| restaurant | `restaurant@tomato.test` | `tomato-demo-restaurant-2026` |
| rider | `rider@tomato.test` | `tomato-demo-rider-2026` |
| admin | `admin@tomato.test` | `tomato-demo-admin-2026` |

## API walkthrough

With the server running, paste this in a second terminal in the project folder. Needs `curl`, `jq` and `openssl`.

```bash
U=http://localhost:3000
login() { curl -s $U/api/auth/login -H 'content-type: application/json' \
  -d "{\"email\":\"$1@tomato.test\",\"password\":\"tomato-demo-$1-2026\"}"; }
CUSTOMER=$(login customer | jq -r .token)
RESTAURANT=$(login restaurant | jq -r .token); RESTAURANT_ID=$(login restaurant | jq -r .user.id)
RIDER=$(login rider | jq -r .token);           RIDER_ID=$(login rider | jq -r .user.id)
status() { curl -s $U/api/orders/$ORDER/status -H "authorization: Bearer $1" \
  -H 'content-type: application/json' -d "{\"status\":\"$2\"}" | jq -c '{status,rider_id}'; }

# 1. order
ORDER=$(curl -s $U/api/orders -H "authorization: Bearer $CUSTOMER" -H "idempotency-key: $(date +%s%N)" \
  -H 'content-type: application/json' \
  -d "{\"restaurant_id\":\"$RESTAURANT_ID\",\"items\":[{\"name\":\"Dosa\",\"price\":200,\"qty\":2}],\"delivery_location\":{\"lat\":12.98,\"lng\":77.60}}" | jq -r .id)
echo "order $ORDER"

# 2. signed payment (the secret is the one in your .env)
SECRET=$(grep '^WEBHOOK_SECRET=' .env | tail -1 | cut -d= -f2-)
BODY="{\"id\":\"evt_$ORDER\",\"type\":\"payment.succeeded\",\"data\":{\"order_id\":\"$ORDER\",\"amount\":400}}"
T=$(date +%s)
SIG=$(printf '%s.%s' "$T" "$BODY" | openssl dgst -sha256 -hmac "$SECRET" | sed 's/^.* //')
curl -s $U/api/payments/webhook -H "x-signature: t=$T,v1=$SIG" -H 'content-type: application/json' -d "$BODY"; echo

# 3. restaurant accepts, then food is ready
status $RESTAURANT ACCEPTED
status $RESTAURANT READY

# 4. rider sends a position and is offered the order
curl -s $U/api/riders/$RIDER_ID/location -H "authorization: Bearer $RIDER" \
  -H 'content-type: application/json' -d '{"lat":12.9720,"lng":77.5950}'; echo
sleep 3
OFFER=$(curl -s $U/api/riders/$RIDER_ID/offers -H "authorization: Bearer $RIDER" | jq -r ".offers[] | select(.order_id==\"$ORDER\") | .offer_id")
echo "offer $OFFER"

# 5. rider accepts, picks up, delivers
curl -s -X POST $U/api/riders/$RIDER_ID/offers/$OFFER/accept -H "authorization: Bearer $RIDER"; echo
curl -sN --max-time 2 $U/api/orders/$ORDER/track -H "authorization: Bearer $CUSTOMER"    # live status, position, ETA
status $RIDER PICKED_UP
status $RIDER DELIVERED

# 6. tracking and support after delivery
curl -sN --max-time 2 $U/api/orders/$ORDER/track -H "authorization: Bearer $CUSTOMER"
curl -s $U/api/support/ask -H "authorization: Bearer $CUSTOMER" -H 'content-type: application/json' \
  -d "{\"question\":\"where is my order?\",\"order_id\":\"$ORDER\"}"; echo
```

All routes: `POST /api/auth/login`, `POST /api/eval/actors`, `POST /api/orders`, `GET /api/orders/:id`, `POST /api/orders/:id/status`, `GET /api/orders/:id/track`, `POST /api/payments/webhook`, `POST /api/riders/:id/location`, `GET /api/riders/:id/offers`, `POST /api/riders/:id/offers/:offerId/accept`, `POST /api/support/ask`, `GET /api/admin/delays`, `GET /health`, `GET /health/ready`, `GET /docs`.

## Tests, typecheck, load simulator

```bash
npm run typecheck
npm test                   # needs Docker: the tests start their own Postgres and Redis
```

For the simulator, start the server with `ENABLE_EVAL_HOOKS=true` in `.env`, then:

```bash
set -a; . ./.env; set +a
npx tsx scripts/simulate.ts                 # 300 orders in 2 minutes, 100 riders
npx tsx scripts/simulate.ts --orders 200    # 200 orders, 100 riders
```

Results on 26 Dec, one run each, on a laptop (Intel i5-1235U, 14 GiB, Ubuntu 26.04, Node 26.13, charging, no CPU limit on the server):

| Run | Result |
|---|---|
| typecheck | no errors |
| tests | 520 of 520 passed, 24 files |
| 300 orders | all delivered in 148 s; rider saw the offer after READY: p50 0.49 s, p95 0.94 s, worst 1.0 s |
| 200 orders | all delivered in 194 s; p50 0.55 s, p95 0.96 s, worst 1.01 s |

No order went to two riders and no rider went over capacity in either run. Riders look for offers every 1 s, so that is part of each wait.

## Feature status

"Tests" means the files in `test/`. "Run" means run locally on 26 Dec for this document. "Live" means checked earlier on the demo deployment.

| Requirement | Status | Verified by | Limits |
|---|---|---|---|
| M1 auth, four roles, validation, one error format | Done | tests; run: four logins, also on live | Tokens cannot be revoked |
| M2 state machine, no duplicate orders | Done | tests; run: walkthrough, retry after database outage | Idempotency keys never expire |
| M3 rider locations, offline after 60 s | Done | tests; run: Redis outage and data loss; live | Reported positions are trusted |
| M4 dispatch, 30 s accept, no double assignment | Done | race tests; run: simulator; live: 300 orders, p95 1.51 s | A rider who accepts then vanishes keeps the order |
| M5 live tracking with ETA | Done | tests; run: walkthrough; live | ETA is straight-line at 20 km/h |
| M6 signed payment webhook | Done | tests; run: old, repeated, wrong amount, cancelled; live | A repeat within 300 s gets 200, with no effect |
| M7 AI support and delay reasons | Done | tests; run: stand-in model down, slow, 429; live: real model | The model only picks a lookup; one lookup per question |
| G1 race tests | Done | `test/dispatch-races.test.ts` | |
| G2 simulator, 200 orders, 100 riders | Done | run | Riders jitter around one point; they do not follow a route |
| Bonus: rate limiting | Done | tests; live | Only order creation, pings and login |
| Bonus: batching 2 orders on a route | Not done | | A rider can hold 2 orders, but routes are not planned |
| Bonus: surge-aware assignment | Not done | | |
| OpenAPI docs | Done | run: a script checked all 14 operations | The new examples reach the live demo at the next deploy |

Also: the live demo sleeps when idle, there is no way to list orders, and an order not offered within 15 minutes waits for the restaurant or admin to cancel it. All known gaps are in [ARCHITECTURE.md](ARCHITECTURE.md#security).

## AI usage log

**Tools.** Claude Code (Claude Sonnet 5.6, named as co-author on the commits) for plans, code, tests, docs and checks, including separate agents asked to attack the work.

| Date | What Claude Code did | What I checked, changed or decided |
|---|---|---|
| 25 Dec | Research notes, design plan, project foundation | |
| 25 Dec | Login and roles | Asked for an audit of the plan before approving; chose to publish the demo admin password; kept a login queue after comparing options |
| 25 Dec | Deployment steps, diagnosis of a failed first deploy | Created the Render services myself and fixed the database address |
| 25 Dec | Orders and state machine, then probing over real HTTP | Decided the duplicate-request answers, who may cancel, and to keep client prices as a known limit; picked what to fix |
| 25 Dec | Payment webhook | Had the plan attacked before approving; asked for the `duplicate` flag and extra tests |
| 25 Dec | Rider locations, dispatch, simulator | Cut rider reassignment from the plan; asked whether a failed database write leaves a rider offline, and a test showed it did; stayed on the free instance |
| 25 Dec | Live tracking | Had the plan audited twice before approving |
| 26 Dec | AI support | Approved answers written by the server, not the model; added the model key myself |
| 26 Dec | Rate limiting, then an outside test of the live app | Chose rate limiting as the one bonus; picked what to fix and what to list as limits |
| 26 Dec | Rewrote these docs, added `/docs` examples | Set the structure and the rule that every claim is run first |

**How output was checked:** tests (for fixes, written to fail first), guards removed one at a time to see that a test fails, a second agent that had not written the code, real HTTP runs, load runs and checks on the live app. I pushed only after approving.

**Mistakes caught and fixed** (more in [docs/BUGLOG.md](docs/BUGLOG.md)):

- The plan required a 32-character webhook secret; the organisers' one is shorter, so the live server would not have started.
- A frozen database left requests unanswered, and the same idempotency key with a changed body could replay the first order.
- A rider could keep pinging and stay offline, in three different ways.
- The docs said a refund request asked along with another question was answered; with the real model it was dropped.
- The docs said a location ping is 5 Redis commands. Counted with `MONITOR`: 7 sent by the app, 11 run.

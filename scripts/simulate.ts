// Drives a running server: moving riders, paid orders, accepts and deliveries, then checks the result.
//
//   BASE_URL=http://localhost:3000 WEBHOOK_SECRET=... npx tsx scripts/simulate.ts
//     --orders 300 --seconds 120   orders, created evenly over this long (G2: --orders 200)
//     --riders 100 --ignore 0.1    riders, and the share that never answers an offer
//     --customers 50               customers who place them (1 tries the per-customer limit)
//     --near -45,-120              where they all are
//     --poll 1                     seconds between a rider's looks for offers
//   DATABASE_URL also compares each rider's stored load with their offers; REDIS_URL counts commands.
//
// Exits 1 on a double assignment, a rider over capacity or an order not delivered, judged from the
// answers the API gave.
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { Redis } from 'ioredis';
import pg from 'pg';
import { sign } from '../src/modules/payments/signature.ts';

const { values } = parseArgs({
  options: {
    orders: { type: 'string', default: '300' },
    seconds: { type: 'string', default: '120' },
    riders: { type: 'string', default: '100' },
    customers: { type: 'string', default: '50' },
    ignore: { type: 'string', default: '0.1' },
    poll: { type: 'string', default: '1' },
    near: { type: 'string', default: '-45,-120' },
  },
});
const { BASE_URL = 'http://localhost:3000', WEBHOOK_SECRET, DATABASE_URL, REDIS_URL } = process.env;
if (!WEBHOOK_SECRET) throw new Error('WEBHOOK_SECRET is required');
const [lat, lng] = values.near.split(',').map(Number) as [number, number];
const [orderCount, seconds, riderCount] = [Number(values.orders), Number(values.seconds), Number(values.riders)];
/** How long a rider "travels" before pickup and again before delivery. */
const LEG_MS = 4_000;

const violations: string[] = [];
const errors = new Map<string, number>();
const note = (what: string) => errors.set(what, (errors.get(what) ?? 0) + 1);
/** Answers refused by the server's rate limits. There should be none. */
let limited = 0;

async function call(path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const raw = typeof body === 'string' ? body : body === undefined ? undefined : JSON.stringify(body);
  try {
    const response = await fetch(BASE_URL + path, {
      method: raw === undefined && !path.endsWith('/accept') ? 'GET' : 'POST',
      headers: {
        ...(raw !== undefined && { 'content-type': 'application/json' }),
        ...(token && { authorization: `Bearer ${token}` }),
        ...headers,
      },
      body: raw,
      signal: AbortSignal.timeout(20_000),
    });
    if (response.status === 429) limited++;
    return { status: response.status, body: (await response.json()) as any };
  } catch (error) {
    note(`${path.split('/').slice(0, 3).join('/')} ${(error as Error).name}`);
    return { status: 0, body: undefined };
  }
}

/** Repeats a call that failed for lack of capacity: every one used here is safe to repeat. */
async function insist(path: string, token?: string, body?: unknown, headers?: Record<string, string>) {
  for (let attempt = 1; ; attempt++) {
    const result = await call(path, token, body, headers);
    if ((result.status !== 0 && result.status < 500) || attempt === 5) return result;
    note(`retried after ${result.status}`);
    await sleep(200 * attempt);
  }
}

const actors = await insist('/api/eval/actors', undefined, {
  riders: riderCount,
  restaurants: 10,
  customers: Number(values.customers),
  near: { lat, lng },
});
if (actors.status !== 200) throw new Error(`eval/actors answered ${actors.status}: is ENABLE_EVAL_HOOKS true?`);
const { riders, restaurants, customers } = actors.body;

interface Order {
  restaurant: { id: string; token: string };
  readyAt?: number;
  offeredAt?: number;
  rider?: string;
  delivered?: boolean;
}
const orders = new Map<string, Order>();
let done = false;

async function ride(rider: { id: string; token: string; capacity: number }, index: number) {
  const ignores = index < riderCount * Number(values.ignore);
  const held = new Map<string, { due: number; status: 'PICKED_UP' | 'DELIVERED' }>();
  let nextPing = 0;
  await sleep(index * 10);
  while (!done) {
    if (Date.now() >= nextPing) {
      const at = { lat: lat + (Math.random() - 0.5) / 200, lng: lng + (Math.random() - 0.5) / 200 };
      const ping = await call(`/api/riders/${rider.id}/location`, rider.token, at);
      if (ping.status !== 200) note(`ping ${ping.status}`);
      nextPing = Date.now() + 5_000;
    }
    const listed = await call(`/api/riders/${rider.id}/offers`, rider.token);
    for (const offer of listed.body?.offers ?? []) {
      const order = orders.get(offer.order_id);
      if (!order) continue;
      order.offeredAt ??= Date.now();
      if (ignores) continue;
      const answer = await insist(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, rider.token);
      if (answer.status !== 200) {
        note(`accept ${answer.status} ${answer.body?.error?.code}`);
        continue;
      }
      if (order.rider && order.rider !== rider.id) violations.push(`order ${offer.order_id} accepted by two riders`);
      order.rider = rider.id;
      held.set(offer.order_id, { due: Date.now() + LEG_MS, status: 'PICKED_UP' });
      if (held.size > rider.capacity) violations.push(`rider ${rider.id} holds ${held.size} orders`);
    }
    for (const [id, job] of held) {
      if (Date.now() < job.due) continue;
      const moved = await insist(`/api/orders/${id}/status`, rider.token, { status: job.status });
      // A 409 after a retry means the first try went through.
      if (moved.status !== 200 && moved.status !== 409) continue;
      if (job.status === 'DELIVERED') {
        held.delete(id);
        orders.get(id)!.delivered = true;
      } else held.set(id, { due: Date.now() + LEG_MS, status: 'DELIVERED' });
    }
    await sleep(Number(values.poll) * 1_000);
  }
}

async function placeOrder(index: number) {
  const restaurant = restaurants[index % restaurants.length];
  const customer = customers[index % customers.length];
  const placed = await insist(
    '/api/orders',
    customer.token,
    { restaurant_id: restaurant.id, items: [{ name: 'Dosa', qty: 1, price: 100 }] },
    { 'idempotency-key': randomUUID() },
  );
  if (placed.status !== 201) return note(`order ${placed.status}`);
  const id: string = placed.body.id;
  orders.set(id, { restaurant });
  const raw = JSON.stringify({ id: `evt_${id}`, type: 'payment.succeeded', data: { order_id: id, amount: 100 } });
  const t = Math.floor(Date.now() / 1000);
  const paid = await insist('/api/payments/webhook', undefined, raw, {
    'x-signature': `t=${t},v1=${sign(WEBHOOK_SECRET!, t, Buffer.from(raw))}`,
  });
  if (paid.status !== 200) return note(`payment ${paid.status}`);
  for (const status of ['ACCEPTED', 'READY']) {
    const sent = Date.now();
    const moved = await insist(`/api/orders/${id}/status`, restaurant.token, { status });
    if (moved.status !== 200 && moved.status !== 409) return note(`${status} ${moved.status}`);
    if (status === 'READY') orders.get(id)!.readyAt = sent;
  }
}

const redis = REDIS_URL ? new Redis(REDIS_URL) : undefined;
await redis?.call('CONFIG', 'RESETSTAT').catch(() => {});

const started = Date.now();
const riding = riders.map(ride);
// Let every rider ping once first.
await sleep(riderCount * 10 + 2_000);
const placing: Promise<unknown>[] = [];
for (let i = 0; i < orderCount; i++) {
  placing.push(placeOrder(i));
  await sleep((seconds * 1000) / orderCount);
}
await Promise.all(placing);
const delivered = () => [...orders.values()].filter((order) => order.delivered).length;
const deadline = Date.now() + 300_000;
let reported = 0;
while (delivered() < orders.size && Date.now() < deadline) {
  await sleep(1_000);
  if (Date.now() - reported > 15_000) {
    console.log(`${delivered()} of ${orders.size} delivered`);
    reported = Date.now();
  }
}
done = true;
await Promise.all(riding);
const took = (Date.now() - started) / 1000;

// The server's own view of every order.
for (const [id, order] of orders) {
  const seen = await insist(`/api/orders/${id}`, order.restaurant.token);
  if (seen.body?.status !== 'DELIVERED') violations.push(`order ${id} is ${seen.body?.status}, not delivered`);
  else if (seen.body.rider_id !== order.rider) violations.push(`order ${id} names a rider who did not accept it last`);
}
if (orders.size < orderCount) violations.push(`only ${orders.size} of ${orderCount} orders were placed`);

if (DATABASE_URL) {
  const db = new pg.Client({ connectionString: DATABASE_URL });
  await db.connect();
  const { rows } = await db.query(
    `SELECT id FROM riders r WHERE load <> (SELECT count(*) FROM offers o WHERE o.rider_id = r.id
       AND o.status IN ('PENDING','ACCEPTED')) OR load > capacity`,
  );
  if (rows.length) violations.push(`${rows.length} riders have a load that differs from their offers`);
  await db.end();
}

const waits = [...orders.values()]
  .filter((o) => o.readyAt && o.offeredAt)
  .map((o) => o.offeredAt! - o.readyAt!)
  .sort((a, b) => a - b);
const at = (share: number) => (waits[Math.min(waits.length - 1, Math.floor(waits.length * share))] ?? 0) / 1000;
console.log(`\n${orders.size} orders, ${delivered()} delivered, ${riderCount} riders, ${took.toFixed(0)} s`);
console.log(`READY until a rider saw the offer (they look every ${values.poll} s): p50 ${at(0.5)} s, p95 ${at(0.95)} s, worst ${at(1)} s`);
console.log('not as hoped:', Object.fromEntries(errors));
console.log(`answers with 429: ${limited}`);
if (redis) {
  const stats = String(await redis.info('commandstats')).match(/^cmdstat_[^:]+:calls=\d+/gm) ?? [];
  const calls = stats.map((line) => Number(line.split('=')[1]));
  console.log(`Redis commands: ${calls.reduce((a, b) => a + b, 0)}`);
  redis.disconnect();
}
console.log(violations.length ? `FAIL\n${violations.slice(0, 20).join('\n')}\n(${violations.length} in all)` : 'PASS');
process.exitCode = violations.length ? 1 : 0;

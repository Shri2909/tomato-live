import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createLogger } from '../src/logger.ts';
import { createRedis } from '../src/redis.ts';
import { NEAR, startApp, type TestApp } from './helpers/app.ts';
import { startValkey, world } from './helpers/dispatch.ts';

let valkey: Awaited<ReturnType<typeof startValkey>>;
let t: TestApp;
let w: ReturnType<typeof world>;

beforeAll(async () => {
  valkey = await startValkey();
  t = await startApp(createLogger('silent'), { redis: valkey.redis });
  w = world(t, valkey.redis);
}, 300_000);

afterAll(async () => {
  await t?.stop();
  await valkey?.stop();
});

beforeEach(() => w.reset());

async function within(ms: number, check: () => Promise<boolean>) {
  const end = Date.now() + ms;
  do {
    if (await check()) return true;
    await sleep(50);
  } while (Date.now() < end);
  return false;
}

const post = (url: string, id: string, role: 'rider' | 'restaurant', payload?: object) =>
  t.app.inject({ method: 'POST', url, headers: t.bearer(id, role), payload });
const ping = (rider: string) => post(`/api/riders/${rider}/location`, rider, 'rider', NEAR);
const setStatus = (order: string, id: string, role: 'rider' | 'restaurant', status: string) =>
  post(`/api/orders/${order}/status`, id, role, { status });
const accepted = async (order: string) => {
  const [offer] = await w.offers(order);
  return post(`/api/riders/${offer.rider_id}/offers/${offer.id}/accept`, offer.rider_id, 'rider');
};
const offeredWithin = (order: string, ms: number) => within(ms, async () => (await w.offers(order)).length > 0);

/** A paid order the restaurant has accepted, one step before READY. */
async function cooking() {
  const who = await w.place();
  const order = await w.readyOrder(who);
  await w.sql("UPDATE orders SET status = 'ACCEPTED', ready_at = NULL WHERE id = $1", [order]);
  return { who, order };
}

describe('the dispatch worker', () => {
  it('offers an order soon after the restaurant marks it READY', async () => {
    const { who, order } = await cooking();
    await ping(who.rider);
    await setStatus(order, who.restaurant, 'restaurant', 'READY');

    expect(await offeredWithin(order, 800)).toBe(true);
  });

  it('offers a waiting order soon after a rider first pings', async () => {
    const { who, order } = await cooking();
    await setStatus(order, who.restaurant, 'restaurant', 'READY');
    await sleep(300);
    await ping(who.rider);

    expect(await offeredWithin(order, 800)).toBe(true);
  });

  it('offers the next order as soon as a delivery frees the slot', async () => {
    const { who, order } = await cooking();
    await w.sql('UPDATE riders SET capacity = 1 WHERE id = $1', [who.rider]);
    await ping(who.rider);
    await setStatus(order, who.restaurant, 'restaurant', 'READY');
    await offeredWithin(order, 800);
    await accepted(order);
    const next = await w.readyOrder(who);
    await sleep(1_500);
    expect(await w.offers(next)).toEqual([]);

    await setStatus(order, who.rider, 'rider', 'PICKED_UP');
    await setStatus(order, who.rider, 'rider', 'DELIVERED');
    expect(await offeredWithin(next, 800)).toBe(true);
  });

  it('expires a lapsed offer and moves it to the next rider by itself', async () => {
    const who = await w.place();
    const [first, second] = [await w.rider(1), await w.rider(2)];
    const order = await w.readyOrder(who);
    expect(await offeredWithin(order, 4_000)).toBe(true);
    await w.sql('UPDATE offers SET expires_at = clock_timestamp()');

    expect(await within(4_000, async () => (await w.offers(order)).length === 2)).toBe(true);
    expect((await w.offers(order)).map((o) => [o.rider_id, o.status])).toEqual([
      [first, 'EXPIRED'],
      [second, 'PENDING'],
    ]);
  }, 20_000);

  it('finds a waiting order again after Redis loses everything', async () => {
    const who = await w.place();
    const order = await w.readyOrder(who);
    await valkey.redis.flushall();
    await w.rider(1);

    expect(await offeredWithin(order, 5_000)).toBe(true);
  }, 20_000);
});

describe('Redis away', () => {
  it('still takes a status change, and shuts down promptly', async () => {
    const gone = createRedis('redis://127.0.0.1:1', createLogger('silent'));
    const other = await startApp(createLogger('silent'), { redis: gone });
    const { restaurant, customer } = await other.actors();
    const { rows } = await other.pool.query(
      `INSERT INTO orders (customer_id, restaurant_id, total, items, delivery_lat, delivery_lng, status, payment_status)
       VALUES ($1, $2, 1, '[]', 0, 0, 'ACCEPTED', 'PAID') RETURNING id`,
      [customer, restaurant],
    );
    const started = Date.now();
    const response = await other.app.inject({
      method: 'POST',
      url: `/api/orders/${rows[0].id}/status`,
      headers: other.bearer(restaurant, 'restaurant'),
      payload: { status: 'READY' },
    });
    expect(response.statusCode).toBe(200);
    expect(Date.now() - started).toBeLessThan(1_000);

    await sleep(1_500);
    const closing = Date.now();
    await other.stop();
    gone.disconnect();
    expect(Date.now() - closing).toBeLessThan(8_000);
  }, 120_000);
});

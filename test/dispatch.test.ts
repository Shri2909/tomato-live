import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { listOffers, offerOrder, runPass, stopStale } from '../src/modules/dispatch/offers.ts';
import { savePing } from '../src/modules/locations/store.ts';
import { expectError, startApp, type TestApp } from './helpers/app.ts';
import { north, startValkey, world } from './helpers/dispatch.ts';

let valkey: Awaited<ReturnType<typeof startValkey>>;
let t: TestApp;
let w: ReturnType<typeof world>;

beforeAll(async () => {
  valkey = await startValkey();
  // No Redis given to the app, so no worker runs: each pass here is run by hand.
  t = await startApp();
  w = world(t, valkey.redis);
}, 300_000);

afterAll(async () => {
  await t?.stop();
  await valkey?.stop();
});

beforeEach(() => w.reset());

const pass = () => runPass(t.pool, valkey.redis, { radiusKm: 5, maxAgeMinutes: 15 });
const offeredTo = async (order: string) => (await w.offers(order)).map((offer) => offer.rider_id);

describe('who is offered an order', () => {
  it('is the nearest rider, who then holds a slot for 30 s', async () => {
    const who = await w.place();
    const [far, near] = [await w.rider(3), await w.rider(1)];
    const order = await w.readyOrder(who);
    await pass();

    expect(await offeredTo(order)).toEqual([near]);
    expect([await w.load(near), await w.load(far)]).toEqual([1, 0]);
    const [row] = await w.sql('SELECT extract(epoch FROM expires_at - created_at)::float8 AS seconds FROM offers');
    expect(row.seconds).toBeCloseTo(30, 0);
    expect(await w.events(order)).toEqual(['offer_created']);
  });

  it('skips a full rider', async () => {
    const who = await w.place();
    const [full, next] = [await w.rider(1, 1), await w.rider(2)];
    await w.sql('UPDATE riders SET load = 1 WHERE id = $1', [full]);
    const order = await w.readyOrder(who);
    await pass();

    expect(await offeredTo(order)).toEqual([next]);
  });

  it('skips a rider outside the radius or silent for over 60 s', async () => {
    const who = await w.place();
    await w.rider(6);
    const silent = await w.rider(0.5);
    await savePing(valkey.redis, silent, north(0.5), Date.now() - 61_000);
    const order = await w.readyOrder(who);
    await pass();

    expect(await offeredTo(order)).toEqual([]);
  });

  it('skips a rider who is in Redis but has no row in the database', async () => {
    const who = await w.place();
    await savePing(valkey.redis, randomUUID(), north(0.1));
    const real = await w.rider(2);
    const order = await w.readyOrder(who);
    await pass();

    expect(await offeredTo(order)).toEqual([real]);
  });

  it('gives one rider no more orders than their capacity, oldest first', async () => {
    const who = await w.place();
    const rider = await w.rider(1);
    const [newest, oldest, middle] = [await w.readyOrder(who, 1), await w.readyOrder(who, 30), await w.readyOrder(who, 10)];
    await pass();
    await pass();

    expect([await offeredTo(oldest), await offeredTo(middle), await offeredTo(newest)]).toEqual([[rider], [rider], []]);
    expect(await w.load(rider)).toBe(2);
  });

  it('records once that no rider is available', async () => {
    const order = await w.readyOrder(await w.place());
    await pass();
    await pass();

    expect(await w.events(order)).toEqual(['no_rider_available']);
  });

  it('is not held up by an order someone else has locked', async () => {
    const who = await w.place();
    await w.rider(1);
    const [locked, free] = [await w.readyOrder(who, 30), await w.readyOrder(who, 1)];
    const holder = await t.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM orders WHERE id = $1 FOR UPDATE', [locked]);
      await pass();
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }

    expect([(await offeredTo(locked)).length, (await offeredTo(free)).length]).toEqual([0, 1]);
  });

  it('is nobody once the order has waited 15 minutes, which is recorded once', async () => {
    const who = await w.place();
    await w.rider(1);
    const order = await w.readyOrder(who, 15 * 60 + 1);
    await pass();

    expect(await stopStale(t.pool, 15)).toEqual([order]);
    expect(await stopStale(t.pool, 15)).toEqual([]);
    expect([await offeredTo(order), await w.events(order)]).toEqual([[], ['dispatch_stopped']]);
  });

  it('is nobody for an order that is cancelled or already has a rider', async () => {
    const who = await w.place();
    const rider = await w.rider(1);
    const [cancelled, taken] = [await w.readyOrder(who), await w.readyOrder(who)];
    await w.sql("UPDATE orders SET status = 'CANCELLED' WHERE id = $1", [cancelled]);
    await w.sql('UPDATE orders SET rider_id = $2 WHERE id = $1', [taken, rider]);

    expect([await offerOrder(t.pool, cancelled, [rider]), await offerOrder(t.pool, taken, [rider])]).toEqual([false, false]);
    expect(await w.load(rider)).toBe(0);
  });
});

describe('a long pass', () => {
  it('does not offer to a rider who goes silent in the middle of it', async () => {
    const who = await w.place();
    const rider = await w.rider(1, 2);
    const [first, second] = [await w.readyOrder(who, 20), await w.readyOrder(who, 10)];
    // Straight after the first offer, the rider's last ping becomes 120 s old.
    let offers = 0;
    const pool = new Proxy(t.pool, {
      get: (target, name) =>
        name !== 'query'
          ? Reflect.get(target, name)
          : async (sql: string, values: unknown[]) => {
              const result = await target.query(sql, values);
              if (sql.includes('offer_order') && ++offers === 1) {
                await savePing(valkey.redis, rider, north(1), Date.now() - 120_000);
              }
              return result;
            },
    });
    await runPass(pool, valkey.redis, { radiusKm: 5, maxAgeMinutes: 15 });

    expect([await offeredTo(first), await offeredTo(second)]).toEqual([[rider], []]);
    expect(await w.events(second)).toEqual(['no_rider_available']);
  });
});

describe('who is next', () => {
  const lapse = (order: string, secondsAgo: number) =>
    w.sql(
      `WITH done AS (UPDATE offers SET status = 'EXPIRED', expires_at = clock_timestamp() - $2 * interval '1 second'
                     WHERE order_id = $1 AND status = 'PENDING' RETURNING rider_id)
       UPDATE riders SET load = load - 1 WHERE id IN (SELECT rider_id FROM done)`,
      [order, secondsAgo],
    );

  it('is a rider never offered this order, though farther', async () => {
    const who = await w.place();
    const [first, second] = [await w.rider(1), await w.rider(2)];
    const order = await w.readyOrder(who);
    await pass();
    await lapse(order, 0);
    await pass();

    expect(await offeredTo(order)).toEqual([first, second]);
  });

  it('is a rider never offered this order, even once the nearer one has rested', async () => {
    const who = await w.place();
    const [first, second] = [await w.rider(1), await w.rider(2)];
    const order = await w.readyOrder(who);
    await pass();
    await lapse(order, 40);
    await pass();

    expect(await offeredTo(order)).toEqual([first, second]);
  });

  it('is the only rider again, 30 s after their offer lapsed and not before', async () => {
    const who = await w.place();
    const only = await w.rider(1);
    const order = await w.readyOrder(who);
    await pass();
    await lapse(order, 29);
    await pass();
    expect(await offeredTo(order)).toEqual([only]);

    await w.sql("UPDATE offers SET expires_at = expires_at - interval '2 seconds'");
    await pass();
    expect(await offeredTo(order)).toEqual([only, only]);
  });
});

describe('GET /api/riders/:id/offers', () => {
  const get = (rider: string, as = rider, role: 'rider' | 'admin' | 'customer' = 'rider') =>
    t.app.inject({ url: `/api/riders/${rider}/offers`, headers: t.bearer(as, role) });

  it('lists pending, unexpired offers in exactly the shape of the brief', async () => {
    const who = await w.place();
    const rider = await w.rider(1);
    const order = await w.readyOrder(who);
    await pass();
    const [offer] = await w.offers(order);

    expect((await get(rider)).json()).toEqual({ offers: [{ offer_id: offer.id, order_id: order }] });
    expect((await get(rider, randomUUID(), 'admin')).statusCode).toBe(200);

    await w.sql('UPDATE offers SET expires_at = clock_timestamp()');
    expect((await get(rider)).json()).toEqual({ offers: [] });
    expect(await listOffers(t.pool, rider)).toEqual([]);
  });

  it('is only for that rider or an admin', async () => {
    const [mine, theirs] = [await w.rider(1), await w.rider(2)];
    expectError(await get(mine, theirs), 403, 'FORBIDDEN');
    expectError(await get(mine, mine, 'customer'), 403, 'FORBIDDEN');
    expectError(await t.app.inject({ url: `/api/riders/${mine}/offers` }), 401, 'UNAUTHENTICATED');
    expectError(await get('abc', mine), 404, 'NOT_FOUND');
  });

  it('lets the offered rider read the order, and no other rider', async () => {
    const who = await w.place();
    const [offered, other] = [await w.rider(1), await w.rider(2)];
    const order = await w.readyOrder(who);
    await pass();
    const read = (rider: string) => t.app.inject({ url: `/api/orders/${order}`, headers: t.bearer(rider, 'rider') });

    expect((await read(offered)).statusCode).toBe(200);
    expectError(await read(other), 403, 'FORBIDDEN');
  });
});

describe('what a pass costs', () => {
  // On a small server every round trip to the database waits for CPU time, so they are counted.
  async function roundTrips(work: () => Promise<unknown>) {
    const query = vi.spyOn(t.pool, 'query');
    const connect = vi.spyOn(t.pool, 'connect');
    try {
      await work();
      // pool.query takes a connection through connect() itself, so the two are not added up.
      return { queries: query.mock.calls.length, transactions: connect.mock.calls.length - query.mock.calls.length };
    } finally {
      query.mockRestore();
      connect.mockRestore();
    }
  }

  it('is one statement for each offer and nothing for an order no rider can take', async () => {
    const who = await w.place();
    await w.rider(1, 2);
    await w.rider(2, 2);
    for (let i = 0; i < 12; i++) await w.readyOrder(who, 12 - i);
    const cost = await roundTrips(pass);

    expect((await w.sql('SELECT count(*)::int AS n FROM offers'))[0].n).toBe(4);
    // The waiting orders, the free slots, one per offer, and one to record the eight left over.
    expect(cost).toEqual({ queries: 7, transactions: 0 });
  });
});

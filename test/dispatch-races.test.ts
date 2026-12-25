import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { expireDue, offerOrder } from '../src/modules/dispatch/offers.ts';
import { expectError, startApp, type TestApp } from './helpers/app.ts';
import { startValkey, world } from './helpers/dispatch.ts';

let valkey: Awaited<ReturnType<typeof startValkey>>;
let t: TestApp;
let w: ReturnType<typeof world>;

beforeAll(async () => {
  valkey = await startValkey();
  t = await startApp();
  w = world(t, valkey.redis);
}, 300_000);

afterAll(async () => {
  await t?.stop();
  await valkey?.stop();
});

beforeEach(() => w.reset());

const accept = (rider: string, offerId: string, as = rider) =>
  t.app.inject({ method: 'POST', url: `/api/riders/${rider}/offers/${offerId}/accept`, headers: t.bearer(as, 'rider') });

const cancel = (order: string, restaurant: string) =>
  t.app.inject({
    method: 'POST',
    url: `/api/orders/${order}/status`,
    headers: t.bearer(restaurant, 'restaurant'),
    payload: { status: 'CANCELLED' },
  });

/** A READY order offered to one rider. */
async function offered() {
  const who = await w.place();
  const rider = await w.rider(1);
  const order = await w.readyOrder(who);
  await offerOrder(t.pool, order, [rider]);
  const [offer] = await w.offers(order);
  return { who, rider, order, offer: offer.id as string };
}

/** Runs `work` while another session holds the row, then lets go. */
async function holding<T>(table: 'orders' | 'riders', id: string, work: (holder: pg.PoolClient) => Promise<T>): Promise<T> {
  const holder = await t.pool.connect();
  try {
    await holder.query('BEGIN');
    await holder.query(`SELECT 1 FROM ${table} WHERE id = $1 FOR UPDATE`, [id]);
    return await work(holder);
  } finally {
    await holder.query('ROLLBACK');
    holder.release();
  }
}

const lapse = () => w.sql('UPDATE offers SET expires_at = clock_timestamp()');
const status = async (order: string) => (await w.offers(order)).map((offer) => offer.status);

describe('POST /api/riders/:id/offers/:offerId/accept', () => {
  it('gives the order to the rider, who keeps the one slot', async () => {
    const { rider, order, offer } = await offered();
    const response = await accept(rider, offer);

    expect([response.statusCode, response.json()]).toEqual([200, { offer_id: offer, order_id: order, status: 'ACCEPTED' }]);
    expect(await w.order(order)).toEqual({ status: 'READY', rider_id: rider });
    expect([await w.load(rider), await status(order)]).toEqual([1, ['ACCEPTED']]);
    expect(await w.events(order)).toEqual(['offer_created', 'offer_accepted']);
  });

  it('is accepted with a JSON content type and no body', async () => {
    const { rider, offer } = await offered();
    const response = await t.app.inject({
      method: 'POST',
      url: `/api/riders/${rider}/offers/${offer}/accept`,
      headers: { ...t.bearer(rider, 'rider'), 'content-type': 'application/json' },
    });
    expect(response.statusCode).toBe(200);
  });

  it('answers a repeat with 200, during and after the delivery', async () => {
    const { rider, order, offer } = await offered();
    await accept(rider, offer);
    expect((await accept(rider, offer)).statusCode).toBe(200);
    await w.sql("UPDATE offers SET status = 'COMPLETED'");
    expect((await accept(rider, offer)).statusCode).toBe(200);
    expect(await w.events(order)).toEqual(['offer_created', 'offer_accepted']);
  });

  it('refuses a late accept with 409 even before the timer has run, and changes nothing', async () => {
    const { rider, order, offer } = await offered();
    await lapse();

    expectError(await accept(rider, offer), 409, 'OFFER_EXPIRED');
    expect([await w.order(order), await status(order), await w.load(rider)]).toEqual([
      { status: 'READY', rider_id: null },
      ['PENDING'],
      1,
    ]);
    await expireDue(t.pool);
    expectError(await accept(rider, offer), 409, 'OFFER_EXPIRED');
  });

  it('refuses an offer that was revoked by a cancel', async () => {
    const { who, rider, order, offer } = await offered();
    await cancel(order, who.restaurant);

    expectError(await accept(rider, offer), 409, 'OFFER_NOT_AVAILABLE');
    expect([await status(order), await w.load(rider)]).toEqual([['REVOKED'], 0]);
    expect(await w.events(order)).toEqual(['offer_created', 'offer_revoked', 'status_changed']);
  });

  it('is only for the rider offered it', async () => {
    const { rider, offer, order } = await offered();
    const other = await w.rider(2);
    expectError(await accept(other, offer), 404, 'NOT_FOUND');
    expectError(await accept(rider, offer, other), 403, 'FORBIDDEN');
    expectError(await accept(rider, randomUUID()), 404, 'NOT_FOUND');
    expectError(await accept(rider, 'abc'), 404, 'NOT_FOUND');
    expectError(await t.app.inject({ method: 'POST', url: `/api/riders/${rider}/offers/${offer}/accept` }), 401, 'UNAUTHENTICATED');
    expect(await w.order(order)).toEqual({ status: 'READY', rider_id: null });
  });
});

describe('expiry', () => {
  it('ends a lapsed offer, frees the slot and records it, leaving a live one alone', async () => {
    const lapsed = await offered();
    await lapse();
    const live = await offered();
    await expireDue(t.pool);

    expect([await status(lapsed.order), await w.load(lapsed.rider)]).toEqual([['EXPIRED'], 0]);
    expect([await status(live.order), await w.load(live.rider)]).toEqual([['PENDING'], 1]);
    expect(await w.events(lapsed.order)).toEqual(['offer_created', 'offer_expired']);
  });
});

describe('races', () => {
  it('two passes offer one order once', async () => {
    const who = await w.place();
    const riders = [await w.rider(1), await w.rider(2)];
    const order = await w.readyOrder(who);
    const made = await Promise.all([offerOrder(t.pool, order, riders), offerOrder(t.pool, order, riders)]);

    expect(made.filter(Boolean)).toHaveLength(1);
    expect(await w.offers(order)).toHaveLength(1);
    expect((await w.load(riders[0]!)) + (await w.load(riders[1]!))).toBe(1);
  });

  it('two orders cannot both take the last slot', async () => {
    const who = await w.place();
    const rider = await w.rider(1, 1);
    const orders = [await w.readyOrder(who), await w.readyOrder(who)];
    const both = await holding('riders', rider, async () => {
      const pending = Promise.all(orders.map((order) => offerOrder(t.pool, order, [rider])));
      await t.waitForBlocked(2);
      return { pending };
    });

    expect((await both.pending).filter(Boolean)).toHaveLength(1);
    expect(await w.load(rider)).toBe(1);
  });

  it('no offer is made for an order that is being cancelled (F26)', async () => {
    const who = await w.place();
    const rider = await w.rider(1);
    const order = await w.readyOrder(who);
    await holding('orders', order, async (holder) => {
      await holder.query("UPDATE orders SET status = 'CANCELLED' WHERE id = $1", [order]);
      expect(await offerOrder(t.pool, order, [rider])).toBe(false);
      await holder.query('COMMIT');
    });

    expect(await offerOrder(t.pool, order, [rider])).toBe(false);
    expect(await w.load(rider)).toBe(0);
  });

  it('an offer that lapses while accept waits for the lock is refused', async () => {
    const { rider, order, offer } = await offered();
    await w.sql("UPDATE offers SET expires_at = clock_timestamp() + interval '500 milliseconds'");
    const late = await holding('orders', order, async () => {
      const response = accept(rider, offer).then((r) => r);
      await t.waitForBlocked(1);
      await sleep(700);
      return { response };
    });

    expectError(await late.response, 409, 'OFFER_EXPIRED');
    expect(await w.order(order)).toEqual({ status: 'READY', rider_id: null });
  });

  it('two accepts at once are one accept', async () => {
    const { rider, order, offer } = await offered();
    const both = await holding('orders', order, async () => {
      const pending = Promise.all([accept(rider, offer), accept(rider, offer)]);
      await t.waitForBlocked(2);
      return { pending };
    });

    expect((await both.pending).map((r) => r.statusCode)).toEqual([200, 200]);
    expect([await w.load(rider), await w.events(order)]).toEqual([1, ['offer_created', 'offer_accepted']]);
  });

  it.each(['cancel', 'accept'] as const)('cancel against accept, %s first, leaves no slot held', async (first) => {
    const { who, rider, order, offer } = await offered();
    const calls = { cancel: () => cancel(order, who.restaurant).then((r) => r), accept: () => accept(rider, offer).then((r) => r) };
    const second = first === 'cancel' ? 'accept' : 'cancel';
    const both = await holding('orders', order, async () => {
      const a = calls[first]();
      await t.waitForBlocked(1);
      const b = calls[second]();
      await t.waitForBlocked(2);
      return { a, b };
    });
    const results = { [first]: await both.a, [second]: await both.b };

    expect(results.cancel!.statusCode).toBe(200);
    expect(results.accept!.statusCode).toBe(first === 'accept' ? 200 : 409);
    expect([(await w.order(order)).status, await status(order), await w.load(rider)]).toEqual(['CANCELLED', ['REVOKED'], 0]);
  });

  it('two timers free one slot, not two, of a rider who holds another offer (expire only pending)', async () => {
    const who = await w.place();
    const rider = await w.rider(1, 2);
    const [lapsed, live] = [await w.readyOrder(who), await w.readyOrder(who)];
    await offerOrder(t.pool, lapsed, [rider]);
    await offerOrder(t.pool, live, [rider]);
    await w.sql('UPDATE offers SET expires_at = clock_timestamp() WHERE order_id = $1', [lapsed]);
    const both = await holding('orders', lapsed, async () => {
      const pending = Promise.all([expireDue(t.pool), expireDue(t.pool)]);
      await t.waitForBlocked(2);
      return { pending };
    });

    expect((await both.pending).reduce((a, b) => a + b)).toBe(1);
    expect([await w.load(rider), await status(lapsed), await status(live)]).toEqual([1, ['EXPIRED'], ['PENDING']]);
  });

  it('two timers expire one offer once', async () => {
    const { rider, order } = await offered();
    await lapse();
    const both = await holding('orders', order, async () => {
      const pending = Promise.all([expireDue(t.pool), expireDue(t.pool)]);
      await t.waitForBlocked(2);
      return { pending };
    });

    expect((await both.pending).reduce((a, b) => a + b)).toBe(1);
    expect([await w.load(rider), await w.events(order)]).toEqual([0, ['offer_created', 'offer_expired']]);
  });
});

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { expectError, NEAR, startApp, type TestApp } from './helpers/app.ts';

let t: TestApp;
beforeAll(async () => {
  t = await startApp();
}, 300_000);
afterAll(() => t?.stop());

const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
type Status = (typeof STATUSES)[number];
type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
type Actors = Awaited<ReturnType<TestApp['actors']>>;

/** An order put straight into the database in any state. A rider is on it from READY onwards. */
async function orderIn(status: Status, who: Actors, { paid = true, rider = true } = {}) {
  const assigned = rider && !['PLACED', 'ACCEPTED'].includes(status);
  const { rows } = await t.pool.query(
    `INSERT INTO orders (customer_id, restaurant_id, rider_id, status, payment_status, total, items, delivery_lat, delivery_lng)
     VALUES ($1, $2, $3, $4, $5, 100, '[{"name":"Item","price":100,"qty":1}]', $6, $7) RETURNING id`,
    [who.customer, who.restaurant, assigned ? who.rider : null, status, paid ? 'PAID' : 'UNPAID', NEAR.lat, NEAR.lng],
  );
  return rows[0].id as string;
}

/** An offer holding one of the rider's slots, as dispatch will make it. */
async function offer(orderId: string, riderId: string, status: 'PENDING' | 'ACCEPTED') {
  await t.pool.query(`INSERT INTO offers (order_id, rider_id, status, expires_at) VALUES ($1, $2, $3, now())`, [
    orderId,
    riderId,
    status,
  ]);
  await t.pool.query('UPDATE riders SET load = load + 1 WHERE id = $1', [riderId]);
}

const load = async (rider: string) => (await t.pool.query('SELECT load FROM riders WHERE id = $1', [rider])).rows[0].load;
const offerStatus = async (orderId: string) =>
  (await t.pool.query('SELECT status FROM offers WHERE order_id = $1', [orderId])).rows.map((row) => row.status);
const row = async (orderId: string) => (await t.pool.query('SELECT * FROM orders WHERE id = $1', [orderId])).rows[0];
const events = (orderId: string) => t.count('order_events WHERE order_id = $1', [orderId]);

const userId = (who: Actors, role: Role) => (role === 'admin' ? randomUUID() : who[role]);
const send = (orderId: string, role: Role, id: string, body: object) =>
  t.app.inject({ method: 'POST', url: `/api/orders/${orderId}/status`, headers: t.bearer(id, role), payload: body });
const read = (orderId: string, role: Role, id: string) =>
  t.app.inject({ method: 'GET', url: `/api/orders/${orderId}`, headers: t.bearer(id, role) });

// Written out by hand, not taken from the code. "ok" 200, "403" forbidden, "409" not from this status.
// Columns: to PLACED, ACCEPTED, READY, PICKED_UP, DELIVERED, CANCELLED. Rows: the current status.
const EXPECTED: Record<Role, Record<Status, string>> = {
  customer: {
    PLACED: '409 403 403 403 403 ok',
    ACCEPTED: '409 403 403 403 403 409',
    READY: '409 403 403 403 403 409',
    PICKED_UP: '409 403 403 403 403 409',
    DELIVERED: '409 403 403 403 403 409',
    CANCELLED: '409 403 403 403 403 409',
  },
  restaurant: {
    PLACED: '409 ok 409 403 403 ok',
    ACCEPTED: '409 409 ok 403 403 ok',
    READY: '409 409 409 403 403 ok',
    PICKED_UP: '409 409 409 403 403 409',
    DELIVERED: '409 409 409 403 403 409',
    CANCELLED: '409 409 409 403 403 409',
  },
  rider: {
    PLACED: '403 403 403 403 403 403',
    ACCEPTED: '403 403 403 403 403 403',
    READY: '409 403 403 ok 409 403',
    PICKED_UP: '409 403 403 409 ok 403',
    DELIVERED: '409 403 403 409 409 403',
    CANCELLED: '409 403 403 409 409 403',
  },
  admin: {
    PLACED: '409 403 403 403 403 ok',
    ACCEPTED: '409 403 403 403 403 ok',
    READY: '409 403 403 403 403 ok',
    PICKED_UP: '409 403 403 403 403 ok',
    DELIVERED: '409 403 403 403 403 409',
    CANCELLED: '409 403 403 403 403 409',
  },
};

describe.each(Object.keys(EXPECTED) as Role[])('status changes by the %s', (role) => {
  it.each(STATUSES)('from %s', async (from) => {
    const who = await t.actors();
    for (const [column, to] of STATUSES.entries()) {
      const want = EXPECTED[role][from].split(' ')[column]!;
      const id = await orderIn(from, who);
      const response = await send(id, role, userId(who, role), { status: to });
      const got = response.statusCode === 200 ? 'ok' : `${response.statusCode} ${response.json().error.code}`;
      const code = { ok: 'ok', 403: '403 FORBIDDEN', 409: '409 ILLEGAL_TRANSITION' }[want];
      expect(`${to}: ${got}`).toBe(`${to}: ${code}`);
      const after = await row(id);
      const changed = want === 'ok';
      expect([after.status, after.version, await events(id)]).toEqual(changed ? [to, 2, 1] : [from, 1, 0]);
    }
  });
});

describe('status changes', () => {
  it('runs the whole journey and records each step', async () => {
    const who = await t.actors();
    const id = await orderIn('PLACED', who);
    for (const to of ['ACCEPTED', 'READY'] as const) {
      expect((await send(id, 'restaurant', who.restaurant, { status: to })).json().status).toBe(to);
    }
    await t.pool.query('UPDATE orders SET rider_id = $2 WHERE id = $1', [id, who.rider]);
    for (const to of ['PICKED_UP', 'DELIVERED'] as const) {
      expect((await send(id, 'rider', who.rider, { status: to })).json().status).toBe(to);
    }
    const after = await row(id);
    for (const column of ['accepted_at', 'ready_at', 'picked_up_at', 'delivered_at']) expect(after[column]).toBeInstanceOf(Date);
    const { rows } = await t.pool.query('SELECT from_status, to_status FROM order_events WHERE order_id = $1 ORDER BY id', [id]);
    expect(rows.map((event) => `${event.from_status}>${event.to_status}`)).toEqual([
      'PLACED>ACCEPTED',
      'ACCEPTED>READY',
      'READY>PICKED_UP',
      'PICKED_UP>DELIVERED',
    ]);
  });

  it('names the current status when asked for the same one twice', async () => {
    const who = await t.actors();
    const id = await orderIn('PLACED', who);
    await send(id, 'restaurant', who.restaurant, { status: 'ACCEPTED' });
    const again = await send(id, 'restaurant', who.restaurant, { status: 'ACCEPTED' });
    expectError(again, 409, 'ILLEGAL_TRANSITION');
    expect(again.json().error.message).toBe('Order is ACCEPTED; cannot change to ACCEPTED');
    expect(await events(id)).toBe(1);
  });

  it('will not accept an unpaid order', async () => {
    const who = await t.actors();
    const id = await orderIn('PLACED', who, { paid: false });
    expectError(await send(id, 'restaurant', who.restaurant, { status: 'ACCEPTED' }), 409, 'PAYMENT_REQUIRED');
    expect((await row(id)).status).toBe('PLACED');
    expect((await send(id, 'restaurant', who.restaurant, { status: 'CANCELLED' })).statusCode).toBe(200);
  });

  it('takes any letter case, the American spelling and a reason', async () => {
    const who = await t.actors();
    const id = await orderIn('PLACED', who);
    const response = await send(id, 'customer', who.customer, { status: 'canceled', reason: 'ordered twice' });
    expect(response.json()).toMatchObject({ status: 'CANCELLED', cancel_reason: 'ordered twice' });
    const { rows } = await t.pool.query('SELECT meta FROM order_events WHERE order_id = $1', [id]);
    expect(rows[0].meta).toEqual({ reason: 'ordered twice' });
    expect((await row(id)).cancelled_at).toBeInstanceOf(Date);
  });

  it.each([{}, { status: 'EATEN' }, { status: 3 }, { status: 'CANCELLED', reason: 'r'.repeat(201) }])(
    'rejects %j with 400',
    async (body) => {
      const who = await t.actors();
      const id = await orderIn('PLACED', who);
      expectError(await send(id, 'customer', who.customer, body), 400, 'VALIDATION_ERROR');
    },
  );

  it.each([randomUUID(), 'abc'])('answers 404 for order %s', async (id) => {
    const responses = [await send(id, 'admin', randomUUID(), { status: 'CANCELLED' }), await read(id, 'admin', randomUUID())];
    for (const response of responses) {
      expectError(response, 404, 'NOT_FOUND');
      expect(response.json().error.message).not.toBe('Route not found');
    }
  });

  it.each(['customer', 'restaurant', 'rider'] as const)('refuses another %s and changes nothing', async (role) => {
    const who = await t.actors();
    const stranger = (await t.actors())[role];
    const id = await orderIn('READY', who);
    for (const to of STATUSES) expectError(await send(id, role, stranger, { status: to }), 403, 'FORBIDDEN');
    expectError(await read(id, role, stranger), 403, 'FORBIDDEN');
    expect([(await row(id)).version, await events(id)]).toEqual([1, 0]);
  });
});

describe('cancel reason', () => {
  it('refuses half an emoji and leaves the order as it was', async () => {
    const who = await t.actors();
    const id = await orderIn('PLACED', who);
    const response = await send(id, 'customer', who.customer, { status: 'CANCELLED', reason: 'a\ud800b' });
    expectError(response, 400, 'VALIDATION_ERROR');
    expect((await row(id)).status).toBe('PLACED');
  });
});

describe('GET /api/orders/:id', () => {
  it('shows the order to its customer, restaurant, rider and an admin', async () => {
    const who = await t.actors();
    const id = await orderIn('READY', who);
    for (const role of ['customer', 'restaurant', 'rider', 'admin'] as const) {
      const response = await read(id, role, userId(who, role));
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ id, status: 'READY', total: 100, rider_id: who.rider });
    }
    expectError(await t.app.inject(`/api/orders/${id}`), 401, 'UNAUTHENTICATED');
  });
});

/** Holds the order row until both requests are queued behind it, so they really do overlap. */
async function race(orderId: string, requests: (() => ReturnType<typeof send>)[]) {
  const holder = await t.pool.connect();
  await holder.query('BEGIN');
  await holder.query('SELECT 1 FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
  const pending = requests.map((request) => request().then((response) => response));
  try {
    await t.waitForBlocked(requests.length);
  } finally {
    await holder.query('ROLLBACK');
    holder.release();
  }
  const responses = (await Promise.all(pending)).sort((a, b) => a.statusCode - b.statusCode);
  expect(responses[0]!.statusCode).toBe(200);
  expectError(responses[1]!, 409, 'ILLEGAL_TRANSITION');
  expect(await events(orderId)).toBe(1);
}

describe('two changes to one order at once', () => {
  it('lets one of two accepts through', async () => {
    const who = await t.actors();
    const id = await orderIn('PLACED', who);
    const accept = () => send(id, 'restaurant', who.restaurant, { status: 'ACCEPTED' });
    await race(id, [accept, accept]);
  });

  it('lets either the accept or the customer cancel win, never both', async () => {
    const who = await t.actors();
    const id = await orderIn('PLACED', who);
    await race(id, [
      () => send(id, 'restaurant', who.restaurant, { status: 'ACCEPTED' }),
      () => send(id, 'customer', who.customer, { status: 'CANCELLED' }),
    ]);
  });

  it('frees one slot when delivery is reported twice', async () => {
    const who = await t.actors();
    const [id, other] = [await orderIn('PICKED_UP', who), await orderIn('PICKED_UP', who)];
    await offer(id, who.rider, 'ACCEPTED');
    await offer(other, who.rider, 'ACCEPTED');
    const deliver = () => send(id, 'rider', who.rider, { status: 'DELIVERED' });
    await race(id, [deliver, deliver]);
    expect(await load(who.rider)).toBe(1);
  });
});

describe('rider slots', () => {
  it('frees only the slot of the order that ends', async () => {
    const who = await t.actors();
    const [first, second] = [await orderIn('READY', who), await orderIn('PICKED_UP', who)];
    await offer(first, who.rider, 'ACCEPTED');
    await offer(second, who.rider, 'ACCEPTED');

    await send(first, 'restaurant', who.restaurant, { status: 'CANCELLED' });
    expect([await load(who.rider), await offerStatus(first), await offerStatus(second)]).toEqual([1, ['REVOKED'], ['ACCEPTED']]);

    await send(second, 'rider', who.rider, { status: 'DELIVERED' });
    expect([await load(who.rider), await offerStatus(second)]).toEqual([0, ['COMPLETED']]);
  });

  it('withdraws an unanswered offer when the order is cancelled', async () => {
    const who = await t.actors();
    const id = await orderIn('READY', who, { rider: false });
    await offer(id, who.rider, 'PENDING');
    await send(id, 'restaurant', who.restaurant, { status: 'CANCELLED' });
    expect([await load(who.rider), await offerStatus(id)]).toEqual([0, ['REVOKED']]);
  });

  it('does not free a slot again for an offer that already expired', async () => {
    const who = await t.actors();
    const id = await orderIn('PLACED', who);
    await t.pool.query(`INSERT INTO offers (order_id, rider_id, status, expires_at) VALUES ($1, $2, 'EXPIRED', now())`, [
      id,
      who.rider,
    ]);
    const response = await send(id, 'customer', who.customer, { status: 'CANCELLED' });
    expect(response.statusCode).toBe(200);
    expect(await load(who.rider)).toBe(0);
    expect(await offerStatus(id)).toEqual(['EXPIRED']);
  });

  it('lets only an admin cancel after pickup, and frees the slot', async () => {
    const who = await t.actors();
    const id = await orderIn('PICKED_UP', who);
    await offer(id, who.rider, 'ACCEPTED');
    for (const role of ['restaurant', 'customer'] as const) {
      expectError(await send(id, role, who[role], { status: 'CANCELLED' }), 409, 'ILLEGAL_TRANSITION');
    }
    expectError(await send(id, 'rider', who.rider, { status: 'CANCELLED' }), 403, 'FORBIDDEN');
    expect(await load(who.rider)).toBe(1);

    const response = await send(id, 'admin', randomUUID(), { status: 'CANCELLED' });
    expect(response.statusCode).toBe(200);
    expect([await load(who.rider), await offerStatus(id)]).toEqual([0, ['REVOKED']]);
  });
});

describe('/docs', () => {
  it('lists the three routes, the key header and a body example', async () => {
    const { paths } = (await t.app.inject('/docs/json')).json();
    const create = paths['/api/orders'].post;
    expect(create.parameters.map((parameter: { name: string }) => parameter.name)).toContain('Idempotency-Key');
    expect(create.requestBody.content['application/json'].example.items).toHaveLength(1);
    expect(paths['/api/orders/{id}'].get.security).toEqual([{ bearerAuth: [] }]);
    const { status } = paths['/api/orders/{id}/status'].post.requestBody.content['application/json'].schema.properties;
    expect(status.example ?? status.examples).toBeDefined();
  });
});

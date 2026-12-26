import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { createLogger } from '../src/logger.ts';
import { sign } from '../src/modules/payments/signature.ts';
import { expectError, startApp, WEBHOOK_SECRET, type TestApp } from './helpers/app.ts';

const URL = '/api/payments/webhook';
let logs = '';
const sink = new Writable({
  write(chunk, _encoding, done) {
    logs += String(chunk);
    done();
  },
});

let t: TestApp;
beforeAll(async () => {
  t = await startApp(createLogger('info', sink));
}, 300_000);
afterAll(() => t?.stop());

const now = () => Math.floor(Date.now() / 1000);
const header = (raw: string, at = now(), secret = WEBHOOK_SECRET) => `t=${at},v1=${sign(secret, at, Buffer.from(raw))}`;

/** Sends exactly these bytes, signed unless another header is given. */
const send = (raw: string, signature: string | null = header(raw), type = 'application/json') =>
  t.app.inject({
    method: 'POST',
    url: URL,
    headers: { 'content-type': type, ...(signature === null ? {} : { 'x-signature': signature }) },
    payload: raw,
  });

const event = (order: { id: string; total: number }, more: { id?: string; amount?: unknown; type?: string } = {}) =>
  JSON.stringify({
    id: more.id ?? `evt_${randomUUID()}`,
    type: more.type ?? 'payment.succeeded',
    data: { order_id: order.id, amount: 'amount' in more ? more.amount : order.total },
  });

async function placeOrder() {
  const who = await t.actors();
  const response = await t.app.inject({
    method: 'POST',
    url: '/api/orders',
    headers: { ...t.bearer(who.customer, 'customer'), 'idempotency-key': randomUUID() },
    payload: { restaurant_id: who.restaurant, items: [{ name: 'Pizza', price: 200, qty: 2 }] },
  });
  expect(response.statusCode).toBe(201);
  return { who, id: response.json().id as string, total: response.json().total as number };
}
type Placed = Awaited<ReturnType<typeof placeOrder>>;

const setStatus = (order: Placed, role: 'customer' | 'restaurant', status: string) =>
  t.app.inject({
    method: 'POST',
    url: `/api/orders/${order.id}/status`,
    headers: t.bearer(order.who[role], role),
    payload: { status },
  });
const row = async (id: string) => (await t.pool.query('SELECT * FROM orders WHERE id = $1', [id])).rows[0];
const recorded = (id: string) => t.count('payment_events WHERE order_id = $1', [id]);
const paidEvents = (id: string) => t.count(`order_events WHERE order_id = $1 AND type = 'payment_succeeded'`, [id]);

/** Nothing about the order or its payment changed. */
async function untouched(id: string) {
  const order = await row(id);
  expect([order.payment_status, order.version, order.paid_at]).toEqual(['UNPAID', 1, null]);
  expect([await recorded(id), await paidEvents(id)]).toEqual([0, 0]);
}

describe('a good payment', () => {
  it('marks the order paid once, leaves it PLACED and lets the restaurant accept', async () => {
    const order = await placeOrder();
    expectError(await setStatus(order, 'restaurant', 'ACCEPTED'), 409, 'PAYMENT_REQUIRED');

    const response = await send(event(order));
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ received: true });

    const paid = await row(order.id);
    expect([paid.status, paid.payment_status, paid.version]).toEqual(['PLACED', 'PAID', 2]);
    expect(paid.paid_at).not.toBeNull();
    expect([await recorded(order.id), await paidEvents(order.id)]).toEqual([1, 1]);
    expect((await setStatus(order, 'restaurant', 'ACCEPTED')).statusCode).toBe(200);
  });

  it('is verified over the bytes as sent, whatever their spacing or content type', async () => {
    const order = await placeOrder();
    const raw = `{ "data" : {"amount":${order.total}.0, "order_id":"${order.id}", "note":"caf\\u00e9 ☕"},\n "type":"payment.succeeded", "id":"evt_${randomUUID()}" }`;
    expect((await send(raw, header(raw), 'text/plain')).statusCode).toBe(200);
    expect((await row(order.id)).payment_status).toBe('PAID');
  });

  it('answers a repeat with duplicate and changes nothing, even after the order moved on', async () => {
    const order = await placeOrder();
    const raw = event(order);
    await send(raw);
    await setStatus(order, 'restaurant', 'ACCEPTED');
    const before = await row(order.id);

    for (const signature of [header(raw), header(raw, now() - 5)]) {
      const again = await send(raw, signature);
      expect([again.statusCode, again.json()]).toEqual([200, { received: true, duplicate: true }]);
    }
    expect(await row(order.id)).toEqual(before);
    expect(await recorded(order.id)).toBe(1);
  });

  it('records a second id for a paid order without paying again', async () => {
    const order = await placeOrder();
    await send(event(order));
    const second = event(order);
    expect((await send(second)).json()).toEqual({ received: true });
    expect((await send(second)).json()).toEqual({ received: true, duplicate: true });
    expect((await row(order.id)).version).toBe(2);
    expect([await recorded(order.id), await paidEvents(order.id)]).toEqual([2, 1]);
  });
});

describe('an order priced by the total it was sent with', () => {
  it('is paid by exactly that amount', async () => {
    const who = await t.actors();
    const placed = await t.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { ...t.bearer(who.customer, 'customer'), 'idempotency-key': randomUUID() },
      payload: { restaurant_id: who.restaurant, total: 500 },
    });
    const order = placed.json() as { id: string; total: number };
    expectError(await send(event(order, { amount: 100 })), 422, 'AMOUNT_MISMATCH');
    expect((await send(event(order, { amount: 500 }))).statusCode).toBe(200);
    expect((await row(order.id)).payment_status).toBe('PAID');
  });
});

describe('refused events change nothing', () => {
  it('401 without a good signature, with no reason given', async () => {
    const order = await placeOrder();
    const raw = event(order);
    const answers = [];
    for (const signature of [
      null,
      'nonsense',
      `t=${now()},v1=abc`,
      header(raw, now(), 'wrong-secret'),
      header(`${raw} `),
      header(raw, now() - 600),
      header(raw, now() + 600),
    ]) {
      const response = await send(raw, signature);
      expectError(response, 401, 'INVALID_SIGNATURE');
      answers.push(response.body);
    }
    expect(new Set(answers).size).toBe(1);
    await untouched(order.id);
  });

  it('401 before looking at an unsigned body, 400 for a signed one that makes no sense', async () => {
    for (const raw of ['', '{', '[]', 'null', '{"id":1}']) {
      expectError(await send(raw, null), 401, 'INVALID_SIGNATURE');
      expectError(await send(raw), 400, 'VALIDATION_ERROR');
    }
    const none = await t.app.inject({ method: 'POST', url: URL });
    expectError(none, 401, 'INVALID_SIGNATURE');
  });

  it('400 for a missing or unusable field', async () => {
    const order = await placeOrder();
    const good = JSON.parse(event(order));
    for (const body of [
      { ...good, id: undefined },
      { ...good, id: '' },
      { ...good, id: 'x'.repeat(201) },
      { ...good, id: 'a\u0000b' },
      { ...good, id: '\ud83d' },
      { ...good, type: undefined },
      { ...good, data: undefined },
      { ...good, data: { order_id: order.id } },
      { ...good, data: { order_id: order.id, amount: String(order.total) } },
    ]) {
      expectError(await send(JSON.stringify(body)), 400, 'VALIDATION_ERROR');
    }
    await untouched(order.id);
  });

  it('413 for an oversized body', async () => {
    expectError(await send('x'.repeat(70_000)), 413, 'PAYLOAD_TOO_LARGE');
  });

  it('404 for an unknown order', async () => {
    for (const id of [randomUUID(), 'not-a-uuid']) {
      expectError(await send(event({ id, total: 400 })), 404, 'NOT_FOUND');
    }
  });

  it('422 for a wrong amount, and the same id then works with the right one', async () => {
    const order = await placeOrder();
    const id = `evt_${randomUUID()}`;
    for (const amount of [order.total - 1, order.total + 0.5, 0, -order.total]) {
      expectError(await send(event(order, { id, amount })), 422, 'AMOUNT_MISMATCH');
    }
    await untouched(order.id);
    expect((await send(event(order, { id }))).statusCode).toBe(200);
    // A used id with a wrong amount is still a wrong amount, not a duplicate.
    expectError(await send(event(order, { id, amount: 1 })), 422, 'AMOUNT_MISMATCH');
  });

  it('409 for a cancelled unpaid order', async () => {
    const order = await placeOrder();
    await setStatus(order, 'customer', 'CANCELLED');
    expectError(await send(event(order)), 409, 'ORDER_CANCELLED');
    expect((await row(order.id)).payment_status).toBe('UNPAID');
    expect(await recorded(order.id)).toBe(0);
  });

  it('200 and no effect for a cancelled order that was paid', async () => {
    const order = await placeOrder();
    const first = event(order);
    await send(first);
    await setStatus(order, 'customer', 'CANCELLED');
    const before = await row(order.id);
    expect((await send(first)).json()).toEqual({ received: true, duplicate: true });
    expect((await send(event(order))).json()).toEqual({ received: true });
    expect(await row(order.id)).toEqual(before);
  });

  it('409 when an id already paid for another order', async () => {
    const [first, second] = [await placeOrder(), await placeOrder()];
    const id = `evt_${randomUUID()}`;
    await send(event(first, { id }));
    expectError(await send(event(second, { id })), 409, 'EVENT_ID_REUSED');
    await untouched(second.id);
  });

  it('200 and no record for another event type', async () => {
    const order = await placeOrder();
    for (const raw of [event(order, { type: 'payment.failed' }), '{"id":"evt_x","type":"ping"}']) {
      const response = await send(raw);
      expect([response.statusCode, response.json()]).toEqual([200, { received: true }]);
    }
    await untouched(order.id);
  });
});

describe('at the same moment', () => {
  it('takes one of 20 identical events', async () => {
    const order = await placeOrder();
    const raw = event(order);
    const signature = header(raw);
    const all = await Promise.all(Array.from({ length: 20 }, () => send(raw, signature)));
    expect(all.map((response) => response.statusCode)).toEqual(Array(20).fill(200));
    expect(all.filter((response) => !response.json().duplicate)).toHaveLength(1);
    expect((await row(order.id)).version).toBe(2);
    expect([await recorded(order.id), await paidEvents(order.id)]).toEqual([1, 1]);
  });

  it('pays once for two different ids', async () => {
    const order = await placeOrder();
    const both = await Promise.all([send(event(order)), send(event(order))]);
    expect(both.map((response) => response.statusCode)).toEqual([200, 200]);
    expect((await row(order.id)).version).toBe(2);
    expect(await paidEvents(order.id)).toBe(1);
  });

  it('pays only one of two orders that share an id', async () => {
    for (let round = 0; round < 5; round++) {
      const [first, second] = [await placeOrder(), await placeOrder()];
      const id = `evt_${randomUUID()}`;
      const both = await Promise.all([send(event(first, { id })), send(event(second, { id }))]);
      expect(both.map((response) => response.statusCode).sort()).toEqual([200, 409]);
      const paid = [(await row(first.id)).payment_status, (await row(second.id)).payment_status];
      expect(paid.sort()).toEqual(['PAID', 'UNPAID']);
    }
  });

  it('refuses the second order even while the first has not committed', async () => {
    const [first, second] = [await placeOrder(), await placeOrder()];
    const id = `evt_${randomUUID()}`;
    const holder = await t.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('INSERT INTO payment_events (event_id, order_id, amount) VALUES ($1, $2, $3)', [
        id,
        first.id,
        first.total,
      ]);
      const waiting = send(event(second, { id })).then((response) => response);
      await t.waitForBlocked(1);
      await holder.query('COMMIT');
      expectError(await waiting, 409, 'EVENT_ID_REUSED');
    } finally {
      holder.release();
    }
    await untouched(second.id);
  });

  /** Runs `work` while the order row is locked, so what it sends queues up in the order sent. */
  async function whileLocked(orderId: string, work: () => Promise<void>) {
    const holder = await t.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM orders WHERE id = $1 FOR NO KEY UPDATE', [orderId]);
      await work();
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
  }

  it('lets whichever of cancel and payment comes first win', async () => {
    for (const first of ['cancel', 'payment']) {
      const order = await placeOrder();
      const actions = {
        cancel: () => setStatus(order, 'customer', 'CANCELLED').then((response) => response),
        payment: () => send(event(order)).then((response) => response),
      };
      const second = first === 'cancel' ? 'payment' : 'cancel';
      const sent: Record<string, ReturnType<typeof actions.payment>> = {};
      await whileLocked(order.id, async () => {
        sent[first] = actions[first as keyof typeof actions]();
        await t.waitForBlocked(1);
        sent[second] = actions[second]();
        await t.waitForBlocked(2);
      });
      const cancel = await sent.cancel!;
      const payment = await sent.payment!;
      const after = await row(order.id);
      expect(cancel.statusCode).toBe(200);
      expect(after.status).toBe('CANCELLED');
      expect([payment.statusCode, after.payment_status]).toEqual(first === 'cancel' ? [409, 'UNPAID'] : [200, 'PAID']);
    }
  });

  it('answers 503 and keeps nothing when its database session is killed, then works on resend', async () => {
    const order = await placeOrder();
    const raw = event(order);
    let waiting!: Promise<{ statusCode: number; json: () => any }>;
    await whileLocked(order.id, async () => {
      waiting = send(raw).then((response) => response);
      await t.waitForBlocked(1);
      await t.pool.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE wait_event_type = 'Lock'`);
      expectError(await waiting, 503, 'UNAVAILABLE');
    });
    await untouched(order.id);
    expect((await send(raw)).json()).toEqual({ received: true });
  });
});

describe('around the webhook', () => {
  it('logs what happened without the secret or a signature', async () => {
    logs = '';
    const order = await placeOrder();
    const raw = event(order);
    const signature = header(raw);
    await send(raw, signature);
    await send(event(order, { amount: 1 }));
    await send(raw, header(raw, now(), 'wrong-secret'));
    expect(logs).toContain(order.id);
    expect(logs).toContain('payment refused');
    expect(logs).not.toContain(WEBHOOK_SECRET);
    expect(logs).not.toContain(signature.split('v1=')[1]);
    expect(logs).not.toMatch(/v1=[0-9a-f]{8}/);
  });

  it('shows the header and an example body in /docs', async () => {
    const { post } = (await t.app.inject('/docs/json')).json().paths[URL];
    expect(post.parameters.map((p: { name: string }) => p.name)).toContain('X-Signature');
    const { schema, example } = post.requestBody.content['application/json'];
    expect((example ?? schema.example).type).toBe('payment.succeeded');
    expect(post.security).toBeUndefined();
  });

  it.each([false, true])('is the only route this module made public (eval hooks %s)', async (evalHooks) => {
    const app = await buildApp({
      logger: createLogger('silent'),
      checks: { db: async () => {}, redis: async () => {} },
      jwtSecret: 'x'.repeat(32),
      webhookSecret: WEBHOOK_SECRET,
      db: t.pool,
      evalHooks,
    });
    await app.ready();
    expect(app.publicRoutes.filter((route) => !route.startsWith('HEAD ')).sort()).toEqual(
      [
        'GET /',
        'GET /health',
        'GET /health/ready',
        'POST /api/auth/login',
        'POST /api/payments/webhook',
        ...(evalHooks ? ['POST /api/eval/actors'] : []),
      ].sort(),
    );
    await app.close();
  });
});

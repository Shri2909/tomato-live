import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOrder } from '../src/modules/orders/service.ts';
import { expectError, NEAR, startApp, type TestApp } from './helpers/app.ts';

let t: TestApp;
beforeAll(async () => {
  t = await startApp();
}, 300_000);
afterAll(() => t?.stop());

/** A customer and a restaurant, with a way to place orders as that customer. */
async function setup() {
  const { customer, restaurant, rider } = await t.actors();
  const place = (body: object, key: string | null = randomUUID(), as = customer) =>
    t.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { ...t.bearer(as, 'customer'), ...(key === null ? {} : { 'idempotency-key': key }) },
      payload: body,
    });
  const basic = { restaurant_id: restaurant, items: [{ name: 'Pizza', price: 200, qty: 2 }], delivery_location: NEAR };
  const orders = () => t.count('orders WHERE restaurant_id = $1', [restaurant]);
  return { customer, restaurant, rider, place, basic, orders };
}

describe('POST /api/orders', () => {
  it('refuses a NUL character in an item name and stores nothing', async () => {
    const { restaurant, place, orders } = await setup();
    expectError(await place({ restaurant_id: restaurant, items: [{ name: 'Piz\u0000za' }] }), 400, 'VALIDATION_ERROR');
    expect(await orders()).toBe(0);
  });

  it('creates a PLACED order with a total the server worked out', async () => {
    const { customer, restaurant, place, basic } = await setup();
    const response = await place({ ...basic, items: [...basic.items, { price: 50 }], total: 1, status: 'DELIVERED' });
    expect(response.statusCode).toBe(201);
    const order = response.json();
    expect(order).toEqual({
      id: expect.any(String),
      status: 'PLACED',
      total: 450,
      payment_status: 'UNPAID',
      customer_id: customer,
      restaurant_id: restaurant,
      rider_id: null,
      items: [
        { name: 'Pizza', price: 200, qty: 2 },
        { name: 'Item', price: 50, qty: 1 },
      ],
      delivery_location: NEAR,
      cancel_reason: null,
      created_at: expect.stringMatching(/Z$/),
      updated_at: expect.stringMatching(/Z$/),
    });
    expect(await t.count(`order_events WHERE order_id = $1 AND type = 'order_created' AND to_status = 'PLACED'`, [order.id])).toBe(1);
  });

  it('needs only the restaurant, and fills in the rest', async () => {
    const { restaurant, place } = await setup();
    const order = (await place({ restaurant_id: restaurant })).json();
    const { rows } = await t.pool.query('SELECT lat, lng FROM restaurants WHERE id = $1', [restaurant]);
    expect(order.total).toBe(100);
    expect(order.items).toEqual([{ name: 'Item', price: 100, qty: 1 }]);
    expect(order.delivery_location).toEqual(rows[0]);
  });

  it.each([
    ['restaurantId', (id: string) => ({ restaurantId: id }), 100],
    ['quantity', (id: string) => ({ restaurant_id: id, items: [{ quantity: 3 }] }), 300],
    ['qty', (id: string) => ({ restaurant_id: id, items: [{ qty: 3 }] }), 300],
    ['latitude and longitude', (id: string) => ({ restaurant_id: id, delivery_location: { latitude: 1, longitude: 2 } }), 100],
    ['100 items', (id: string) => ({ restaurant_id: id, items: Array(100).fill({}) }), 10_000],
    ['the highest price', (id: string) => ({ restaurant_id: id, items: [{ price: 10_000_000 }] }), 10_000_000],
    ['the highest qty', (id: string) => ({ restaurant_id: id, items: [{ qty: 1_000 }] }), 100_000],
    ['the highest quantity', (id: string) => ({ restaurant_id: id, items: [{ quantity: 1_000 }] }), 100_000],
    [
      'the largest total the column holds',
      (id: string) => ({
        restaurant_id: id,
        // 2 x 1,000,000,000 + 147,483,647
        items: [{ price: 1_000_000, qty: 1_000 }, { price: 1_000_000, qty: 1_000 }, { price: 147_483, qty: 1_000 }, { price: 647 }],
      }),
      2_147_483_647,
    ],
    ['the edge of the map', (id: string) => ({ restaurant_id: id, delivery_location: { lat: 0, lng: -180 } }), 100],
  ])('accepts %s', async (_name, body, total) => {
    const { restaurant, place } = await setup();
    const response = await place(body(restaurant));
    expect(response.statusCode).toBe(201);
    expect(response.json().total).toBe(total);
  });

  it.each([
    ['no restaurant', { restaurant_id: undefined }],
    ['an empty item list', { items: [] }],
    ['null items', { items: null }],
    ['101 items', { items: Array(101).fill({}) }],
    ['price zero', { items: [{ price: 0 }] }],
    ['a decimal price', { items: [{ price: 9.5 }] }],
    ['a price as text', { items: [{ price: '200' }] }],
    ['a huge price', { items: [{ price: 10_000_001 }] }],
    ['qty zero', { items: [{ qty: 0 }] }],
    ['qty 1001', { items: [{ qty: 1_001 }] }],
    ['quantity zero', { items: [{ quantity: 0 }] }],
    ['a negative quantity', { items: [{ quantity: -5 }] }],
    ['a decimal quantity', { items: [{ quantity: 1.5 }] }],
    ['quantity 1001', { items: [{ quantity: 1_001 }] }],
    ['longitude out of range', { delivery_location: { lat: 0, lng: 180.5 } }],
    ['longitude out of range as lon', { delivery_location: { lat: 0, lon: -999 } }],
    ['an empty name', { items: [{ name: '' }] }],
    ['a long name', { items: [{ name: 'a'.repeat(101) }] }],
    ['a location without lng', { delivery_location: { lat: 1 } }],
    ['latitude out of range', { delivery_location: { lat: 90, lng: 0 } }],
  ])('rejects %s and stores nothing', async (_name, change) => {
    const { place, basic, orders } = await setup();
    const key = randomUUID();
    expectError(await place({ ...basic, ...change }, key), 400, 'VALIDATION_ERROR');
    expect(await orders()).toBe(0);
    expect(await t.count('idempotency_keys WHERE idem_key = $1', [key])).toBe(0);
  });

  it('refuses a total that does not fit the column, and stores nothing', async () => {
    const { restaurant, place, orders } = await setup();
    // 100 items of the highest price and qty: every field is allowed, the total is not.
    for (const items of [Array(100).fill({ price: 10_000_000, qty: 1_000 }), [{ price: 2_147_484, qty: 1_000 }]]) {
      const response = await place({ restaurant_id: restaurant, items });
      expectError(response, 400, 'VALIDATION_ERROR');
      expect(response.json().error.message).toContain('2147483647');
    }
    expect(await orders()).toBe(0);
  });

  it.each([randomUUID(), 'abc'])('answers 404 for restaurant %s, and the key stays usable', async (missing) => {
    const { place, basic } = await setup();
    const key = randomUUID();
    expectError(await place({ ...basic, restaurant_id: missing }, key), 404, 'RESTAURANT_NOT_FOUND');
    expect((await place(basic, key)).statusCode).toBe(201);
  });

  it.each([
    ['dropoff', { dropoff: { lat: 13.01, lng: 77.61 } }],
    ['location', { location: { lat: 13.01, lng: 77.61 } }],
    ['lon', { delivery_location: { lat: 13.01, lon: 77.61 } }],
  ])('delivers to the position sent as %s', async (_name, sent) => {
    const { restaurant, place } = await setup();
    const response = await place({ restaurant_id: restaurant, ...sent });
    expect(response.statusCode).toBe(201);
    expect(response.json().delivery_location).toEqual({ lat: 13.01, lng: 77.61 });
  });

  it.each([
    ['half an emoji', 'Pizza \ud83c'],
    ['the other half', '\udf55'],
  ])('refuses %s in an item name and stores nothing', async (_name, name) => {
    const { restaurant, place, orders } = await setup();
    expectError(await place({ restaurant_id: restaurant, items: [{ name }] }), 400, 'VALIDATION_ERROR');
    expect(await orders()).toBe(0);
  });

  it.each([
    ['text under an unused name', { delivery_location: { lat: 13.01, lng: 77.61 }, location: 'MG Road' }],
    ['null under an unused name', { delivery_location: { lat: 13.01, lng: 77.61 }, dropoff: null }],
    ['an empty delivery_location', { delivery_location: {}, dropoff: { lat: 13.01, lng: 77.61 } }],
  ])('ignores %s', async (_name, sent) => {
    const { restaurant, place } = await setup();
    const response = await place({ restaurant_id: restaurant, ...sent });
    expect(response.statusCode).toBe(201);
    expect(response.json().delivery_location).toEqual({ lat: 13.01, lng: 77.61 });
  });

  it('leaves nothing behind when it fails halfway, and the same key then works', async () => {
    const { place, basic, orders } = await setup();
    const key = randomUUID();
    // Fails the last write, after the order and its event are already inserted.
    await t.pool.query(`CREATE FUNCTION fail_key() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE 'boom'; END $$`);
    await t.pool.query('CREATE TRIGGER fail_key BEFORE INSERT ON idempotency_keys EXECUTE FUNCTION fail_key()');
    const events = await t.count('order_events');
    expectError(await place(basic, key), 500, 'INTERNAL');
    await t.pool.query('DROP TRIGGER fail_key ON idempotency_keys; DROP FUNCTION fail_key()');
    expect(await orders()).toBe(0);
    expect(await t.count('order_events')).toBe(events);
    expect((await place(basic, key)).statusCode).toBe(201);
  });

  it('is for customers only', async () => {
    const { restaurant, rider, basic } = await setup();
    for (const [id, role] of [[restaurant, 'restaurant'], [rider, 'rider']] as const) {
      const headers = { ...t.bearer(id, role), 'idempotency-key': 'k' };
      expectError(await t.app.inject({ method: 'POST', url: '/api/orders', headers, payload: basic }), 403, 'FORBIDDEN');
    }
    expectError(await t.app.inject({ method: 'POST', url: '/api/orders', payload: {} }), 401, 'UNAUTHENTICATED');
  });
});

describe('Idempotency-Key', () => {
  it.each([null, '', '""', '   '])('is required (%j)', async (key) => {
    const { place, basic, orders } = await setup();
    expectError(await place(basic, key), 400, 'IDEMPOTENCY_KEY_REQUIRED');
    expect(await orders()).toBe(0);
  });

  it('is at most 200 characters', async () => {
    const { place, basic } = await setup();
    expect((await place(basic, 'k'.repeat(200))).statusCode).toBe(201);
    expectError(await place(basic, 'k'.repeat(201)), 400, 'VALIDATION_ERROR');
  });

  it('replays the first answer for the same body, whatever the key order or quoting', async () => {
    const { restaurant, place, basic, orders } = await setup();
    const key = randomUUID();
    const first = await place(basic, key);
    const reordered = {
      delivery_location: { lng: NEAR.lng, lat: NEAR.lat },
      items: [{ qty: 2, price: 200, name: 'Pizza' }],
      restaurant_id: restaurant,
    };
    for (const response of [await place(basic, key), await place(reordered, key), await place(basic, `"${key}"`)]) {
      expect(response.statusCode).toBe(201);
      expect(response.body).toBe(first.body);
    }
    expect(await orders()).toBe(1);
  });

  it('takes the total sent when there are no items, as one item of that price', async () => {
    const { restaurant, place } = await setup();
    const order = (await place({ restaurant_id: restaurant, total: 500 })).json();
    expect(order.total).toBe(500);
    expect(order.items).toEqual([{ name: 'Item', price: 500, qty: 1 }]);
  });

  it('never lets a sent total change what the items add up to', async () => {
    const { restaurant, place } = await setup();
    const priced = await place({ restaurant_id: restaurant, total: 500, items: [{ price: 200, qty: 2 }] });
    expect(priced.json().total).toBe(400);
    const unpriced = await place({ restaurant_id: restaurant, total: 500, items: [{ name: 'Dosa' }] });
    expect(unpriced.json().total).toBe(100);
  });

  it.each([0, -5, 99.5, '500', 2_147_483_648])('refuses a total of %j when there are no items', async (total) => {
    const { restaurant, place, orders } = await setup();
    expectError(await place({ restaurant_id: restaurant, total }), 400, 'VALIDATION_ERROR');
    expect(await orders()).toBe(0);
  });

  it('treats a null total as not sent', async () => {
    const { restaurant, place } = await setup();
    expect((await place({ restaurant_id: restaurant, total: null })).json().total).toBe(100);
  });

  const HERE = { lat: 13.01, lng: 77.61 };
  const THERE = { lat: 13.02, lng: 77.62 };

  it.each([
    ['deliveryLocation', { deliveryLocation: HERE }],
    ['delivery', { delivery: HERE }],
    ['customer_location', { customer_location: { latitude: 13.01, longitude: 77.61 } }],
    ['top-level lat and lng', HERE],
    ['top-level latitude and lon', { latitude: 13.01, lon: 77.61 }],
  ])('delivers to %s', async (_name, sent) => {
    const { restaurant, place } = await setup();
    expect((await place({ restaurant_id: restaurant, ...sent })).json().delivery_location).toEqual(HERE);
  });

  it.each([
    ['delivery_location over every other name', { delivery_location: HERE, dropoff: THERE, deliveryLocation: THERE, ...THERE }],
    ['dropoff over the newer names', { dropoff: HERE, deliveryLocation: THERE, ...THERE }],
    ['a named field over top-level lat and lng', { customer_location: HERE, ...THERE }],
  ])('takes %s when they disagree', async (_name, sent) => {
    const { restaurant, place } = await setup();
    expect((await place({ restaurant_id: restaurant, ...sent })).json().delivery_location).toEqual(HERE);
  });

  it.each([
    ['text under delivery', { delivery: 'express' }],
    ['delivery details with no position', { delivery: { note: 'ring twice' } }],
    ['a lone top-level lat', { lat: 13.01 }],
  ])('still ignores %s', async (_name, sent) => {
    const { restaurant, place } = await setup();
    const response = await place({ restaurant_id: restaurant, ...sent });
    expect(response.statusCode).toBe(201);
  });

  it.each([
    ['deliveryLocation', { deliveryLocation: { lat: 90, lng: 0 } }],
    ['delivery', { delivery: { lat: 13.01 } }],
    ['top-level lat and lng', { lat: '13.01', lng: '77.61' }],
  ])('refuses a bad position in %s', async (_name, sent) => {
    const { restaurant, place } = await setup();
    expectError(await place({ restaurant_id: restaurant, ...sent }), 400, 'VALIDATION_ERROR');
  });

  it.each([
    ['an unknown field', { address: 'B' }],
    ['the ignored total', { total: 999 }],
    ['an unknown item field', { items: [{ name: 'Pizza', price: 200, qty: 2, note: 'no onion' }] }],
    ['an unknown location field', { delivery_location: { ...NEAR, floor: 2 } }],
    ['a field written under another name', { items: [{ name: 'Pizza', price: 200, quantity: 2 }] }],
  ])('answers 422 when the body differs only in %s', async (_name, change) => {
    const { place, basic, orders } = await setup();
    const key = randomUUID();
    await place({ ...basic, address: 'A' }, key);
    expectError(await place({ ...basic, address: 'A', ...change }, key), 422, 'IDEMPOTENCY_KEY_REUSED');
    expect(await orders()).toBe(1);
  });

  it('does not fail on an unknown field nested very deep', async () => {
    const { restaurant, customer } = await setup();
    const response = await t.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { ...t.bearer(customer, 'customer'), 'idempotency-key': randomUUID(), 'content-type': 'application/json' },
      payload: `{"restaurant_id":"${restaurant}","x":${'['.repeat(20_000)}${']'.repeat(20_000)}}`,
    });
    expect([201, 400]).toContain(response.statusCode);
  });

  it('replays what it stored, not the order as it is now', async () => {
    const { place, basic } = await setup();
    const key = randomUUID();
    const first = await place(basic, key);
    await t.pool.query(`UPDATE orders SET status = 'CANCELLED' WHERE id = $1`, [first.json().id]);
    const replay = await place(basic, key);
    expect(replay.body).toBe(first.body);
    expect(replay.json().status).toBe('PLACED');
  });

  it.each([
    ['qty', { items: [{ name: 'Pizza', price: 200, qty: 3 }] }],
    ['price', { items: [{ name: 'Pizza', price: 201, qty: 2 }] }],
    ['name', { items: [{ name: 'Pasta', price: 200, qty: 2 }] }],
    ['location', { delivery_location: { lat: 1, lng: 2 } }],
    ['missing location', { delivery_location: undefined }],
    ['restaurant', { restaurant_id: randomUUID() }],
  ])('answers 422 when the %s changes', async (_name, change) => {
    const { place, basic, orders } = await setup();
    const key = randomUUID();
    await place(basic, key);
    expectError(await place({ ...basic, ...change }, key), 422, 'IDEMPOTENCY_KEY_REUSED');
    expect(await orders()).toBe(1);
  });

  it('belongs to one customer', async () => {
    const one = await setup();
    const two = await setup();
    const key = randomUUID();
    const first = await one.place(one.basic, key);
    const second = await two.place(two.basic, key);
    expect([first.statusCode, second.statusCode]).toEqual([201, 201]);
    expect(second.json().id).not.toBe(first.json().id);
  });

  it('answers 409 while the first request is still running, 422 for another body afterwards', async () => {
    const { restaurant, place, basic, orders } = await setup();
    const other = await setup();
    const key = randomUUID();
    const changed = { ...basic, items: [{ price: 999 }] };

    // Holding the restaurant row stops the first request halfway: inserting an order must lock that row.
    const holder = await t.pool.connect();
    await holder.query('BEGIN');
    await holder.query('SELECT 1 FROM restaurants WHERE id = $1 FOR UPDATE', [restaurant]);
    const first = place(basic, key).then((response) => response);
    try {
      await t.waitForBlocked(1);
      expectError(await place(basic, key), 409, 'IDEMPOTENCY_KEY_IN_PROGRESS');
      expectError(await place(changed, key), 409, 'IDEMPOTENCY_KEY_IN_PROGRESS');
      // Only this customer's key is busy.
      expect((await other.place(other.basic, key)).statusCode).toBe(201);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }

    const created = await first;
    expect(created.statusCode).toBe(201);
    expect((await place(basic, key)).body).toBe(created.body);
    expectError(await place(changed, key), 422, 'IDEMPOTENCY_KEY_REUSED');
    expect(await orders()).toBe(1);
  });

  it('makes one order from 20 posts at once', async () => {
    const { place, basic, orders } = await setup();
    const key = randomUUID();
    const responses = await Promise.all(Array.from({ length: 20 }, () => place(basic, key)));
    const created = responses.filter((response) => response.statusCode === 201);
    expect(created.length).toBeGreaterThan(0);
    expect(new Set(created.map((response) => response.body)).size).toBe(1);
    for (const response of responses.filter((r) => r.statusCode !== 201)) {
      expectError(response, 409, 'IDEMPOTENCY_KEY_IN_PROGRESS');
    }
    expect(await orders()).toBe(1);
  });

  it('replays a finished key to every one of 20 retries at once', async () => {
    const { place, basic, orders } = await setup();
    const key = randomUUID();
    const first = await place(basic, key);
    const responses = await Promise.all(Array.from({ length: 20 }, () => place(basic, key)));
    for (const response of responses) {
      expect(response.statusCode).toBe(201);
      expect(response.body).toBe(first.body);
    }
    expect(await orders()).toBe(1);
  });

  it('looks again under the lock, for a key saved just after the first look', async () => {
    const { customer, restaurant, orders } = await setup();
    const key = randomUUID();
    const input = { restaurant_id: restaurant, items: [{ name: 'Item', price: 100, qty: 1 }], delivery_location: null };
    const first = await createOrder(t.pool, customer, key, input, 'hash-a');
    // As if the first look ran before the other request committed.
    const late = { query: async () => ({ rows: [] }), connect: () => t.pool.connect() } as unknown as pg.Pool;
    expect((await createOrder(late, customer, key, input, 'hash-a')).id).toBe(first.id);
    await expect(createOrder(late, customer, key, input, 'hash-b')).rejects.toMatchObject({ status: 422 });
    expect(await orders()).toBe(1);
  });
});

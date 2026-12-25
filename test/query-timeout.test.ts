import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { migrate } from '../src/db/migrate.ts';
import { createPool } from '../src/db/pool.ts';
import { createLogger } from '../src/logger.ts';
import { expectError, startApp, type TestApp } from './helpers/app.ts';

/** Stands between the app and Postgres, so a test can lose or hold back what travels between them. */
async function startProxy(database: URL) {
  const fault = { frozen: false, commit: null as null | 'lose-answer' | 'hold', release: () => {} };
  const sockets = new Set<net.Socket>();
  const server = net.createServer((app) => {
    const db = net.connect(Number(database.port), database.hostname);
    let deaf = false; // the database's answers no longer arrive
    let holding = false;
    app.on('data', (data) => {
      // COMMIT travels as a plain query message.
      if (fault.commit && data.includes('COMMIT\0')) {
        if (fault.commit === 'lose-answer') deaf = true;
        else {
          holding = true;
          fault.release = () => db.write(data);
        }
        fault.commit = null;
        if (holding) return;
      }
      db.write(data);
    });
    db.on('data', (data) => {
      if (!deaf && !fault.frozen) app.write(data);
    });
    // A lost network does not tell the database that the app gave up.
    app.on('close', () => holding || db.end());
    db.on('close', () => app.destroy());
    for (const socket of [app, db]) {
      sockets.add(socket);
      socket.on('error', () => {});
    }
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const through = new URL(database);
  through.hostname = '127.0.0.1';
  through.port = String((server.address() as net.AddressInfo).port);
  const stop = () => {
    for (const socket of sockets) socket.destroy();
    server.close();
  };
  return { url: through.href, fault, stop };
}

let t: TestApp;
let proxy: Awaited<ReturnType<typeof startProxy>>;
let pool: pg.Pool;
let app: Awaited<ReturnType<typeof buildApp>>;
let database: string;

beforeAll(async () => {
  t = await startApp();
  database = t.pool.options.connectionString!;
  proxy = await startProxy(new URL(database));
  pool = createPool(proxy.url, createLogger('silent'), 1_000);
  app = await buildApp({
    logger: createLogger('silent'),
    checks: { db: async () => {}, redis: async () => {} },
    jwtSecret: 'x'.repeat(32),
    webhookSecret: 'whsec_dummy_for_tests',
    db: pool,
  });
  await app.ready();
}, 300_000);
afterAll(async () => {
  await app?.close();
  await pool?.end();
  proxy?.stop();
  await t?.stop();
});
beforeEach(() => {
  proxy.fault.frozen = false;
  proxy.fault.commit = null;
});

async function setup() {
  const { customer, restaurant } = await t.actors();
  const headers = t.bearer(customer, 'customer');
  const place = (key: string) =>
    app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { ...headers, 'idempotency-key': key },
      payload: { restaurant_id: restaurant },
    });
  const read = (id: string) => app.inject({ method: 'GET', url: `/api/orders/${id}`, headers });
  const cancel = (id: string) =>
    app.inject({ method: 'POST', url: `/api/orders/${id}/status`, headers, payload: { status: 'CANCELLED' } });
  const orders = () => t.count('orders WHERE customer_id = $1', [customer]);
  return { place, read, cancel, orders };
}

describe('a database that stops answering', () => {
  it.each(['read', 'create', 'status change'])('a %s gets 503 instead of waiting for ever', async (what) => {
    const { place, read, cancel } = await setup();
    const { id } = (await place(randomUUID())).json();
    proxy.fault.frozen = true;
    const request = what === 'read' ? read(id) : what === 'create' ? place(randomUUID()) : cancel(id);
    expectError(await request, 503, 'UNAVAILABLE');
  }, 15_000);

  it('replays the order when the commit went through and only its answer was lost', async () => {
    const { place, orders } = await setup();
    const key = randomUUID();
    proxy.fault.commit = 'lose-answer';
    expectError(await place(key), 503, 'UNAVAILABLE');
    expect(await orders()).toBe(1);
    const retry = await place(key);
    expect(retry.statusCode).toBe(201);
    const { rows } = await t.pool.query('SELECT order_id FROM idempotency_keys WHERE idem_key = $1', [key]);
    expect(retry.json().id).toBe(rows[0].order_id);
    expect(await orders()).toBe(1);
  }, 15_000);

  it('answers 409 while a late commit is still on its way, then replays it', async () => {
    const { place, orders } = await setup();
    const key = randomUUID();
    proxy.fault.commit = 'hold';
    expectError(await place(key), 503, 'UNAVAILABLE');
    expect(await orders()).toBe(0);
    expectError(await place(key), 409, 'IDEMPOTENCY_KEY_IN_PROGRESS');
    proxy.fault.release();
    while ((await orders()) === 0) await sleep(20);
    expect((await place(key)).statusCode).toBe(201);
    expect(await orders()).toBe(1);
  }, 15_000);

  it('says the order is already cancelled when a status change is retried', async () => {
    const { place, cancel } = await setup();
    const { id } = (await place(randomUUID())).json();
    proxy.fault.commit = 'lose-answer';
    expectError(await cancel(id), 503, 'UNAVAILABLE');
    expectError(await cancel(id), 409, 'ILLEGAL_TRANSITION');
  }, 15_000);
});

it('does not cut off a migration that has to wait longer than the query timeout', async () => {
  const other = new pg.Client({ connectionString: database });
  await other.connect();
  await other.query('BEGIN');
  await other.query('SELECT pg_advisory_xact_lock(727274)'); // the migration lock
  const migration = migrate(database);
  await sleep(9_000);
  await other.query('COMMIT');
  await expect(migration).resolves.toEqual([]);
  await other.end();
}, 30_000);

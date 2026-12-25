import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { migrate } from '../src/db/migrate.ts';
import { createPool } from '../src/db/pool.ts';
import { createLogger } from '../src/logger.ts';
import { createActors, pointNear } from '../src/modules/eval/service.ts';

const checks = { db: async () => {}, redis: async () => {} };
let postgres: StartedPostgreSqlContainer;
let pool: pg.Pool;
let app: Awaited<ReturnType<typeof buildApp>>;

const build = async (evalHooks: boolean) => {
  const deps = { logger: createLogger('silent'), checks, jwtSecret: 'x'.repeat(32), webhookSecret: 'whsec_dummy_for_tests', db: pool, evalHooks };
  const built = await buildApp(deps);
  await built.ready();
  return built;
};

beforeAll(async () => {
  postgres = await new PostgreSqlContainer('postgres:18-alpine').start();
  await migrate(postgres.getConnectionUri());
  pool = createPool(postgres.getConnectionUri(), createLogger('silent'));
  app = await build(true);
}, 300_000);

afterAll(async () => {
  await app?.close();
  await pool?.end();
  await postgres?.stop();
});

const actors = (payload: object) => app.inject({ method: 'POST', url: '/api/eval/actors', payload });
const count = async (sql: string) => (await pool.query(`SELECT count(*)::int AS n FROM ${sql}`)).rows[0].n;
const near = { lat: 12.9716, lng: 77.5946 };

/** Haversine distance in metres. */
function metres(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
}

describe('POST /api/eval/actors', () => {
  it('answers in exactly the shape the brief gives', async () => {
    const response = await actors({ riders: 3, restaurants: 2, customers: 1, near, rider_capacity: 4 });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(Object.keys(body)).toEqual(['riders', 'restaurants', 'customers']);
    expect([body.riders.length, body.restaurants.length, body.customers.length]).toEqual([3, 2, 1]);
    expect(Object.keys(body.riders[0])).toEqual(['id', 'token', 'capacity']);
    expect(Object.keys(body.restaurants[0])).toEqual(['id', 'token']);
    expect(Object.keys(body.customers[0])).toEqual(['id', 'token']);
    expect(body.riders.map((rider: { capacity: number }) => rider.capacity)).toEqual([4, 4, 4]);
  });

  it('gives each actor a working token for its own role, and stores it offline', async () => {
    const body = (await actors({ riders: 1, restaurants: 1, customers: 1, near })).json();
    for (const role of ['rider', 'restaurant', 'customer']) {
      const { id, token } = body[`${role}s`][0];
      expect(app.jwt.verify(token)).toMatchObject({ sub: id, role });
      expect(await count(`users WHERE id = '${id}' AND role = '${role}' AND email IS NULL`)).toBe(1);
    }
    const { rows } = await pool.query('SELECT capacity, load, is_online FROM riders WHERE id = $1', [body.riders[0].id]);
    expect(rows).toEqual([{ capacity: 2, load: 0, is_online: false }]);
  });

  it('places restaurants within 1 km', async () => {
    const body = (await actors({ restaurants: 100, near })).json();
    const ids = body.restaurants.map((restaurant: { id: string }) => restaurant.id);
    const { rows } = await pool.query('SELECT lat, lng FROM restaurants WHERE id = ANY($1::uuid[])', [ids]);
    expect(rows).toHaveLength(100);
    expect(Math.max(...rows.map((row) => metres(near, row)))).toBeLessThan(1_005);
  });

  it('accepts zero coordinates, the far corner and empty counts', async () => {
    expect((await actors({ near: { lat: 0, lng: 0 } })).json()).toEqual({ riders: [], restaurants: [], customers: [] });
    expect((await actors({ restaurants: 20, near: { lat: 85.05112878, lng: 180 } })).statusCode).toBe(200);
  });

  it.each([
    ['no location', { riders: 1 }],
    ['too many riders', { riders: 501, near }],
    ['too many restaurants', { restaurants: 101, near }],
    ['a negative count', { customers: -1, near }],
    ['a fraction', { riders: 1.5, near }],
    ['a huge number', { riders: 1e9, near }],
    ['capacity zero', { riders: 1, rider_capacity: 0, near }],
    ['latitude out of range', { near: { lat: 90, lng: 0 } }],
  ])('rejects %s and writes nothing', async (_name, body) => {
    const before = await count('users');
    expect((await actors(body)).statusCode).toBe(400);
    expect(await count('users')).toBe(before);
  });

  it('leaves nothing behind when a later insert fails', async () => {
    const before = await count('users');
    // Skips the route's validation, so the database refuses the riders after the users are in.
    const call = createActors(pool, { riders: 2, restaurants: 2, customers: 2, near, rider_capacity: 0 });
    await expect(call).rejects.toMatchObject({ code: '23514' });
    expect(await count('users')).toBe(before);
  });

  it('handles the brief-sized call quickly', async () => {
    const started = Date.now();
    const response = await actors({ riders: 100, restaurants: 10, customers: 50, near });
    expect(response.statusCode).toBe(200);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('does not exist when the flag is off', async () => {
    const off = await build(false);
    const response = await off.inject({ method: 'POST', url: '/api/eval/actors', payload: { near } });
    expect(response.statusCode).toBe(404);
    expect((await off.inject('/docs/json')).json().paths['/api/eval/actors']).toBeUndefined();
    await off.close();
  });
});

describe('pointNear', () => {
  it('stays inside valid coordinates everywhere', () => {
    for (const at of [near, { lat: 85.05112878, lng: 180 }, { lat: -85.05112878, lng: -180 }]) {
      for (let i = 0; i < 500; i++) {
        const point = pointNear(at);
        expect(Math.abs(point.lat)).toBeLessThanOrEqual(85.05112878);
        expect(Math.abs(point.lng)).toBeLessThanOrEqual(180);
      }
    }
  });
});

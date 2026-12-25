import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../src/logger.ts';
import { recordPing } from '../src/modules/locations/service.ts';
import { nearbyRiders, savePing } from '../src/modules/locations/store.ts';
import { createSweeper } from '../src/modules/locations/sweep.ts';
import { createRedis, waitForRedis } from '../src/redis.ts';
import { expectError, NEAR, startApp, type TestApp } from './helpers/app.ts';

let valkey: StartedTestContainer;
let redis: Redis;
let t: TestApp;

beforeAll(async () => {
  valkey = await new GenericContainer('valkey/valkey:8-alpine')
    .withExposedPorts(6379)
    .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
    .start();
  redis = createRedis(`redis://${valkey.getHost()}:${valkey.getMappedPort(6379)}`, createLogger('silent'));
  await waitForRedis(redis, 3_000);
  // Its own timer is set far off, so it does not race the sweeps run by hand below.
  t = await startApp(createLogger('silent'), { redis, sweepMs: 3_600_000 });
}, 300_000);

afterAll(async () => {
  await t?.stop();
  redis?.disconnect();
  await valkey?.stop();
});

beforeEach(async () => {
  await redis.flushall();
});

const ping = (rider: string, body: unknown, as = rider) =>
  t.app.inject({
    method: 'POST',
    url: `/api/riders/${rider}/location`,
    headers: t.bearer(as, 'rider'),
    payload: body as object,
  });

const position = async (rider: string) => {
  const [found] = await redis.geopos('riders:geo', rider);
  return found ? { lng: Number(found[0]), lat: Number(found[1]) } : null;
};

/** About this many kilometres north of the restaurant. */
const north = (km: number) => ({ lat: NEAR.lat + km / 111.32, lng: NEAR.lng });

describe('POST /api/riders/:id/location', () => {
  it('stores the position, longitude first, with the time it arrived', async () => {
    const { rider } = await t.actors();
    const before = Date.now();
    const response = await ping(rider, { lat: 12.97, lng: 77.59 });

    expect([response.statusCode, response.json()]).toEqual([200, { ok: true }]);
    const stored = (await position(rider))!;
    expect([stored.lat.toFixed(4), stored.lng.toFixed(4)]).toEqual(['12.9700', '77.5900']);
    const seen = Number(await redis.zscore('riders:seen', rider));
    expect(seen).toBeGreaterThanOrEqual(before);
    expect(seen).toBeLessThanOrEqual(Date.now());
  });

  it('accepts latitude, longitude and lon as other names', async () => {
    const { rider } = await t.actors();
    for (const body of [{ latitude: 1, longitude: 2 }, { lat: 1, lon: 2 }]) {
      await redis.flushall();
      expect((await ping(rider, body)).statusCode).toBe(200);
      expect((await position(rider))!.lng).toBeCloseTo(2, 3);
    }
  });

  it.each([
    ['latitude too far north', '{"lat":86,"lng":0}'],
    ['latitude too far south', '{"lat":-86,"lng":0}'],
    ['longitude out of range', '{"lat":0,"lng":181}'],
    ['text for a number', '{"lat":"12","lng":77}'],
    ['a missing value', '{"lat":12}'],
    ['a number too big to hold', '{"lat":1e400,"lng":0}'],
    ['null', '{"lat":null,"lng":0}'],
    ['an empty object', '{}'],
    ['broken JSON', '{'],
  ])('refuses %s with 400', async (_name, body) => {
    const { rider } = await t.actors();
    const response = await t.app.inject({
      method: 'POST',
      url: `/api/riders/${rider}/location`,
      headers: { ...t.bearer(rider, 'rider'), 'content-type': 'application/json' },
      payload: body,
    });
    expectError(response, 400, 'VALIDATION_ERROR');
    expect(await position(rider)).toBeNull();
  });

  it('is only for the rider named in the path', async () => {
    const [mine, theirs] = [await t.actors(), await t.actors()];
    const url = `/api/riders/${mine.rider}/location`;
    expectError(await ping(mine.rider, NEAR, theirs.rider), 403, 'FORBIDDEN');
    for (const role of ['customer', 'admin'] as const) {
      const response = await t.app.inject({ method: 'POST', url, headers: t.bearer(mine.rider, role), payload: NEAR });
      expectError(response, 403, 'FORBIDDEN');
    }
    expectError(await t.app.inject({ method: 'POST', url, payload: NEAR }), 401, 'UNAUTHENTICATED');
    expectError(await ping('abc', NEAR, mine.rider), 404, 'NOT_FOUND');
    expect(await position(mine.rider)).toBeNull();
  });

  it('keeps one position per rider through parallel pings, the last to arrive winning', async () => {
    const { rider } = await t.actors();
    const all = await Promise.all(Array.from({ length: 20 }, (_, i) => ping(rider, north(i / 10))));
    expect(all.map((response) => response.statusCode)).toEqual(Array(20).fill(200));
    await ping(rider, north(3));

    expect(await redis.zcard('riders:geo')).toBe(1);
    expect((await position(rider))!.lat).toBeCloseTo(north(3).lat, 4);
  });

  it('marks the rider online, and does not write to the database again while they stay online', async () => {
    const { rider } = await t.actors();
    const spy = vi.spyOn(t.pool, 'query');
    // Only the ping's own write: the app's timers query this pool too.
    const writes = () => spy.mock.calls.filter(([sql]) => String(sql).startsWith('UPDATE riders SET is_online = true')).length;
    try {
      await ping(rider, NEAR);
      expect(writes()).toBe(1);
      await ping(rider, north(1));
      await ping(rider, north(2));
      expect(writes()).toBe(1);
    } finally {
      spy.mockRestore();
    }
    expect(await riderRow(rider)).toMatchObject({ is_online: true, offline_since: null });
  });

  it('does not answer ok if Redis could not store the position', async () => {
    const { rider } = await t.actors();
    await redis.set('riders:geo', 'not an index');

    expectError(await ping(rider, NEAR), 500, 'INTERNAL');
  });

  it('appears in the API document', async () => {
    const spec = (await t.app.inject('/docs/json')).json();
    const route = spec.paths['/api/riders/{id}/location'].post;
    expect(route.security).toEqual([{ bearerAuth: [] }]);
    expect(route.requestBody.content['application/json'].schema.required).toEqual(['lat', 'lng']);
  });
});

describe('nearest riders', () => {
  const at = (id: string, km: number, secondsAgo = 0, now = Date.now()) =>
    savePing(redis, id, north(km), now - secondsAgo * 1000);

  it('lists riders inside the radius, nearest first', async () => {
    const [far, near, outside] = [randomUUID(), randomUUID(), randomUUID()];
    await at(far, 4);
    await at(near, 1);
    await at(outside, 6);

    expect(await nearbyRiders(redis, NEAR, 5)).toEqual([near, far]);
  });

  it('orders them by distance, whichever side of the point they are on', async () => {
    // Every direction, at distances unrelated to the direction and to the order they are added in.
    const riders = Array.from({ length: 24 }, (_, i) => ({ id: randomUUID(), km: 0.2 + ((i * 7) % 24) * 0.19 }));
    for (const [i, { id, km }] of riders.entries()) {
      const angle = (i * 2 * Math.PI) / riders.length;
      await savePing(redis, id, {
        lat: NEAR.lat + (km * Math.cos(angle)) / 111.32,
        lng: NEAR.lng + (km * Math.sin(angle)) / (111.32 * Math.cos((NEAR.lat * Math.PI) / 180)),
      });
    }

    const nearestFirst = [...riders].sort((a, b) => a.km - b.km).map((rider) => rider.id);
    expect(await nearbyRiders(redis, NEAR, 5)).toEqual(nearestFirst);
  });

  it('leaves out a rider silent for more than 60 s, even before the sweep', async () => {
    const [recent, silent] = [randomUUID(), randomUUID()];
    const now = Date.now();
    await at(recent, 1, 59, now);
    await at(silent, 0.5, 61, now);

    expect(await nearbyRiders(redis, NEAR, 5, now)).toEqual([recent]);
  });

  it('returns every rider in range, so full ones cannot hide a free one', async () => {
    const riders = Array.from({ length: 150 }, () => randomUUID());
    await Promise.all(riders.map((id, i) => at(id, i / 100)));

    expect(await nearbyRiders(redis, NEAR, 5)).toEqual(riders);
  });

  it('is empty when nobody has pinged', async () => {
    expect(await nearbyRiders(redis, NEAR, 5)).toEqual([]);
  });
});

describe('Redis away', () => {
  it('answers a ping with 503 rather than hanging', async () => {
    const gone = createRedis('redis://127.0.0.1:1', createLogger('silent'));
    const other = await startApp(createLogger('silent'), { redis: gone });
    const { rider } = await other.actors();
    const started = Date.now();
    const response = await other.app.inject({
      method: 'POST',
      url: `/api/riders/${rider}/location`,
      headers: other.bearer(rider, 'rider'),
      payload: NEAR,
    });
    expectError(response, 503, 'UNAVAILABLE');
    expect(Date.now() - started).toBeLessThan(3_000);
    gone.disconnect();
    await other.stop();
  }, 120_000);
});

const riderRow = async (rider: string) =>
  (await t.pool.query('SELECT is_online, offline_since FROM riders WHERE id = $1', [rider])).rows[0];
/** Makes the rider's last ping look this old. */
const age = (rider: string, seconds: number) => redis.zadd('riders:seen', Date.now() - seconds * 1000, rider);
const until = async (check: () => Promise<boolean>) => {
  for (let tries = 0; tries < 100; tries++) {
    if (await check()) return true;
    await sleep(20);
  }
  return false;
};

describe('going offline', () => {
  const sweeper = () => createSweeper(redis, t.pool);

  it('takes a rider silent for over 60 s offline and out of both indexes', async () => {
    const [silent, live] = [(await t.actors()).rider, (await t.actors()).rider];
    await ping(silent, NEAR);
    await ping(live, NEAR);
    await age(silent, 61);
    await age(live, 59);
    await sweeper()();

    expect(await riderRow(silent)).toMatchObject({ is_online: false, offline_since: expect.any(Date) });
    expect(await riderRow(live)).toMatchObject({ is_online: true, offline_since: null });
    expect([await redis.zrange('riders:geo', 0, -1), await redis.zrange('riders:seen', 0, -1)]).toEqual([[live], [live]]);
  });

  it('brings the rider back at their next ping', async () => {
    const { rider } = await t.actors();
    await ping(rider, NEAR);
    await age(rider, 61);
    await sweeper()();
    await ping(rider, NEAR);

    expect(await riderRow(rider)).toMatchObject({ is_online: true, offline_since: null });
    expect(await nearbyRiders(redis, NEAR, 5)).toEqual([rider]);
  });

  it('keeps a rider online who pings while the sweep is taking them offline', async () => {
    const { rider } = await t.actors();
    await ping(rider, NEAR);
    await age(rider, 61);

    const holder = await t.pool.connect();
    await holder.query('BEGIN');
    await holder.query('SELECT 1 FROM riders WHERE id = $1 FOR UPDATE', [rider]);
    const sweeping = sweeper()();
    try {
      await t.waitForBlocked(1);
      await ping(rider, NEAR);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    await sweeping;

    expect(await riderRow(rider)).toMatchObject({ is_online: true, offline_since: null });
    expect(await nearbyRiders(redis, NEAR, 5)).toEqual([rider]);
  });

  it('after Redis loses its data, waits 60 s before taking a missing rider offline', async () => {
    const [gone, back] = [(await t.actors()).rider, (await t.actors()).rider];
    await ping(gone, NEAR);
    await ping(back, NEAR);
    await redis.flushall();

    const sweep = sweeper();
    const start = Date.now();
    await sweep(start);
    await sweep(start + 59_000);
    expect((await riderRow(gone)).is_online).toBe(true);

    await ping(back, NEAR);
    await redis.zadd('riders:seen', start + 60_000, back); // the sweep below is told it is later than it is
    await sweep(start + 61_000);
    expect((await riderRow(gone)).is_online).toBe(false);
    expect((await riderRow(back)).is_online).toBe(true);
  });

  it('is done by a timer while the server runs, and the timer stops with it', async () => {
    const other = await startApp(createLogger('silent'), { redis, sweepMs: 50 });
    const { rider } = await other.actors();
    await savePing(redis, rider, NEAR, Date.now() - 61_000);
    await other.pool.query('UPDATE riders SET is_online = true WHERE id = $1', [rider]);

    const offline = async () =>
      (await other.pool.query('SELECT is_online FROM riders WHERE id = $1', [rider])).rows[0].is_online === false;
    expect(await until(offline)).toBe(true);
    await other.stop();
    const looks = vi.spyOn(other.pool, 'query');
    await sleep(200);
    expect(looks).not.toHaveBeenCalled();
    looks.mockRestore();
  }, 120_000);
});

/** The real database, except that the next write fails as if the connection had dropped. */
const failsOnce = () => {
  let failed = false;
  return {
    query: (sql: string, values?: unknown[]) => {
      if (!failed && sql.startsWith('UPDATE')) {
        failed = true;
        return Promise.reject(new Error('Connection terminated unexpectedly'));
      }
      return t.pool.query(sql, values);
    },
  } as unknown as pg.Pool;
};

describe('a database write that fails', () => {
  it('does not leave a pinging rider offline', async () => {
    const { rider } = await t.actors();
    await expect(recordPing(redis, failsOnce(), rider, NEAR)).rejects.toThrow('Connection terminated');
    await recordPing(redis, t.pool, rider, NEAR);

    expect((await riderRow(rider)).is_online).toBe(true);
  });

  it('does not leave a silent rider online', async () => {
    const { rider } = await t.actors();
    await ping(rider, NEAR);
    await age(rider, 61);
    const sweep = createSweeper(redis, failsOnce());
    await expect(sweep()).rejects.toThrow('Connection terminated');
    await sweep();

    expect((await riderRow(rider)).is_online).toBe(false);
  });
});

describe('a sweep cut off between the database and Redis', () => {
  it('does not leave a pinging rider offline', async () => {
    const { rider } = await t.actors();
    await ping(rider, NEAR);
    await age(rider, 61);
    // The server dies, or Redis fails, after the database write and before the riders are removed.
    const cutOff = new Proxy(redis, {
      get: (target, name) =>
        name === 'eval' ? () => Promise.reject(new Error('Command timed out')) : Reflect.get(target, name).bind(target),
    });
    await expect(createSweeper(cutOff, t.pool)()).rejects.toThrow('Command timed out');
    await ping(rider, NEAR);
    expect((await riderRow(rider)).is_online).toBe(false);

    await createSweeper(redis, t.pool)();
    await ping(rider, NEAR);

    expect((await riderRow(rider)).is_online).toBe(true);
  });
});

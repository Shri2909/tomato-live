import type { Redis } from 'ioredis';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createLogger } from '../src/logger.ts';
import { createBucket, LIMITS } from '../src/plugins/rate-limit.ts';
import { createRedis, waitForRedis } from '../src/redis.ts';
import { expectError, startApp, type TestApp } from './helpers/app.ts';

const log = createLogger('silent');

let valkey: StartedTestContainer;
let redis: Redis;
let url: string;

beforeAll(async () => {
  valkey = await new GenericContainer('valkey/valkey:8-alpine')
    .withExposedPorts(6379)
    .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
    .start();
  url = `redis://${valkey.getHost()}:${valkey.getMappedPort(6379)}`;
  redis = createRedis(url, log);
  await waitForRedis(redis, 3_000);
}, 300_000);

afterAll(async () => {
  redis?.disconnect();
  await valkey?.stop();
});

beforeEach(async () => {
  await redis.flushall();
});

describe('token bucket', () => {
  // A long budget: these are about the counting, not about how fast this machine is.
  const bucket = (client = redis) => createBucket(client, log, { timeoutMs: 5_000 });
  const slow = { burst: 3, perSecond: 0.001 };
  /** As if the last request had been this long ago. */
  const age = (key: string, ms: number) => redis.hincrby(key, 'at', -ms);

  it('allows the burst, then says how long to wait', async () => {
    const take = bucket();
    const limit = { burst: 3, perSecond: 1 };
    for (const remaining of [2, 1, 0]) expect(await take('k', limit)).toEqual({ wait: 0, remaining });
    expect(await take('k', limit)).toEqual({ wait: 1, remaining: 0 });
  });

  it('refills steadily and never beyond the burst', async () => {
    const take = bucket();
    const limit = { burst: 3, perSecond: 1 };
    for (let i = 0; i < 3; i++) await take('k', limit);
    await age('k', 2_000);
    expect((await take('k', limit))!.wait).toBe(0);
    expect((await take('k', limit))!.wait).toBe(0);
    expect((await take('k', limit))!.wait).toBe(1);
    await age('k', 3_600_000);
    expect(await take('k', limit)).toEqual({ wait: 0, remaining: 2 });
  });

  it('gives exactly the burst to 100 requests at once, over two connections', async () => {
    const second = createRedis(url, log);
    await waitForRedis(second, 3_000);
    const takes = [bucket(), bucket(second)];
    const answers = await Promise.all(
      Array.from({ length: 100 }, (_, i) => takes[i % 2]!('k', { burst: 10, perSecond: 0.001 })),
    );
    second.disconnect();
    expect(answers.filter((answer) => answer!.wait === 0)).toHaveLength(10);
  });

  it('expires the key once the bucket would be full again', async () => {
    await bucket()('k', { burst: 60, perSecond: 5 });
    const ttl = await redis.pttl('k');
    expect(ttl).toBeGreaterThan(11_000);
    expect(ttl).toBeLessThanOrEqual(12_000);
  });

  it('keeps counting after Redis forgets its scripts', async () => {
    const take = bucket();
    await take('k', slow);
    await redis.script('FLUSH');
    expect(await take('k', slow)).toEqual({ wait: 0, remaining: 1 });
  });

  it('takes an answer that arrived while the process was held up', async () => {
    const take = createBucket(redis, log);
    await take('k', slow);
    const answer = take('k', slow);
    // What a CPU quota does: nothing here runs for longer than the whole 100 ms budget.
    const until = Date.now() + 300;
    while (Date.now() < until);
    expect(await answer).toEqual({ wait: 0, remaining: 1 });
  });

  it('allows the request when Redis does not answer, and stops asking for a while', async () => {
    let asked = 0;
    const silent = { defineCommand: () => {}, takeToken: () => (asked++, new Promise(() => {})) };
    const take = createBucket(silent as unknown as Redis, log, { pauseMs: 300 });

    const started = Date.now();
    expect(await take('k', slow)).toBeNull();
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(await take('k', slow)).toBeNull();
    expect(asked).toBe(1);
    await sleep(350);
    expect(await take('k', slow)).toBeNull();
    expect(asked).toBe(2);
  });
});

describe('limits on the routes', () => {
  const HEADER = 'cf-connecting-ip';
  let t: TestApp;

  beforeAll(async () => {
    t = await startApp(log, { redis, sweepMs: 3_600_000, rateLimit: { clientIpHeader: HEADER } });
  }, 300_000);

  afterAll(async () => {
    await t?.stop();
  });

  /** Empties a bucket. The time is set ahead, so that nothing refills during the test. */
  const drain = (key: string) => redis.hset(key, { tokens: 0, at: Date.now() + 60_000 });

  // An empty body is refused by validation, so these count against the limit and write nothing.
  const order = (customer: string, payload: object = {}, headers: Record<string, string> = {}) =>
    t.app.inject({ method: 'POST', url: '/api/orders', headers: { ...t.bearer(customer, 'customer'), ...headers }, payload });
  const ping = (rider: string) =>
    t.app.inject({
      method: 'POST',
      url: `/api/riders/${rider}/location`,
      headers: t.bearer(rider, 'rider'),
      payload: { lat: 12.97, lng: 77.59 },
    });
  const login = (headers: Record<string, string> = {}) =>
    t.app.inject({ method: 'POST', url: '/api/auth/login', headers, payload: {} });

  const refused = (response: Awaited<ReturnType<typeof order>>, retryAfter: string, limit: number) => {
    expectError(response, 429, 'RATE_LIMITED');
    expect(response.headers).toMatchObject({
      'retry-after': retryAfter,
      'x-ratelimit-limit': String(limit),
      'x-ratelimit-remaining': '0',
    });
  };

  it('keeps the agreed numbers', () => {
    expect(LIMITS).toEqual({
      order: { burst: 600, perSecond: 10, by: 'user' },
      ping: { burst: 60, perSecond: 5, by: 'user' },
      login: { burst: 30, perSecond: 0.2, by: 'ip' },
    });
  });

  it('limits these three routes and no other', () => {
    // The webhook, eval hook, offers and accept are exempt by not being here.
    expect([...t.app.limitedRoutes].sort()).toEqual([
      'POST /api/auth/login',
      'POST /api/orders',
      'POST /api/riders/:id/location',
    ]);
  });

  it('refuses an order past the limit, creates nothing, and leaves other customers alone', async () => {
    const [mine, other] = [await t.actors(), await t.actors()];
    const body = { restaurant_id: mine.restaurant, items: [{ name: 'Dosa', qty: 1, price: 100 }] };
    const allowed = await order(mine.customer, body, { 'idempotency-key': 'first' });
    expect([allowed.statusCode, allowed.headers['x-ratelimit-limit'], allowed.headers['x-ratelimit-remaining']]).toEqual(
      [201, '600', '599'],
    );

    await drain(`rl:order:${mine.customer}`);
    refused(await order(mine.customer, body, { 'idempotency-key': 'second' }), '1', 600);
    expect(await t.count('orders WHERE customer_id = $1', [mine.customer])).toBe(1);
    expect((await order(other.customer)).statusCode).toBe(400);
  });

  it('refuses a ping past the limit, and only that rider', async () => {
    const [mine, other] = [await t.actors(), await t.actors()];
    await drain(`rl:ping:${mine.rider}`);
    refused(await ping(mine.rider), '1', 60);
    expect((await ping(other.rider)).statusCode).toBe(200);
  });

  it('lets one customer place 300 orders at once, and one rider ping 60 times', async () => {
    const { customer, rider } = await t.actors();
    const orders = await Promise.all(Array.from({ length: 300 }, () => order(customer)));
    const pings = await Promise.all(Array.from({ length: 60 }, () => ping(rider)));
    expect(orders.filter((response) => response.statusCode !== 400)).toEqual([]);
    expect(pings.filter((response) => response.statusCode !== 200)).toEqual([]);
    // Counted, not skipped.
    expect([...orders, ...pings].filter((response) => !response.headers['x-ratelimit-limit'])).toEqual([]);
  });

  it('allows 30 logins from an address and refuses the 31st, whatever else it claims', async () => {
    const from = { [HEADER]: '203.0.113.7' };
    for (let i = 0; i < 30; i++) expect((await login(from)).statusCode).toBe(400);
    refused(await login({ ...from, 'x-forwarded-for': '198.51.100.1' }), '5', 30);
    expect((await login({ [HEADER]: '203.0.113.8' })).statusCode).toBe(400);
  });

  it('counts an IPv6 /64 as one caller', async () => {
    const left = async (address: string) => (await login({ [HEADER]: address })).headers['x-ratelimit-remaining'];
    expect(await left('2001:db8:1:2::1')).toBe('29');
    expect(await left('2001:0db8:0001:0002:ffff:ffff:ffff:ffff')).toBe('28');
    expect(await left('2001:db8:1:3::1')).toBe('29');
  });

  it('does not limit logins when no trusted header says who is calling', async () => {
    const claims: Record<string, string>[] = [{}, { 'x-forwarded-for': '198.51.100.1' }, { [HEADER]: 'not-an-address' }];
    for (const headers of claims) {
      const response = await login(headers);
      expect([response.statusCode, response.headers['x-ratelimit-limit']]).toEqual([400, undefined]);
    }
  });

  // Last: the limiter leaves Redis alone for a while afterwards.
  it('still takes an order, quickly, while Redis is not answering', async () => {
    const { customer, restaurant } = await t.actors();
    await redis.call('CLIENT', 'PAUSE', '2000');
    const started = Date.now();
    const response = await order(
      customer,
      { restaurant_id: restaurant, items: [{ name: 'Dosa', qty: 1, price: 100 }] },
      { 'idempotency-key': 'while-paused' },
    );
    expect(response.statusCode).toBe(201);
    expect(Date.now() - started).toBeLessThan(800);
    await sleep(2_100);
  });
});

import type { Redis } from 'ioredis';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createLogger } from '../src/logger.ts';
import { createBucket } from '../src/plugins/rate-limit.ts';
import { createRedis, waitForRedis } from '../src/redis.ts';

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

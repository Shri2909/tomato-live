import { once } from 'node:events';
import { Redis } from 'ioredis';
import type { Logger } from 'pino';

/** For request handlers: fail within about a second instead of queueing while Redis is away. */
export function createRedis(url: string, log: Logger): Redis {
  const redis = new Redis(url, { maxRetriesPerRequest: 1, enableOfflineQueue: false, commandTimeout: 1_000 });
  redis.on('error', (err) => log.warn({ err }, 'redis connection error'));
  return redis;
}

/** Commands are rejected until the first connection is up, so wait briefly at boot. */
export async function waitForRedis(redis: Redis, timeoutMs: number): Promise<void> {
  if (redis.status === 'ready') return;
  await once(redis, 'ready', { signal: AbortSignal.timeout(timeoutMs) });
}

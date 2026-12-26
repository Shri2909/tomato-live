import type { FastifyBaseLogger } from 'fastify';
import type { Redis, Result } from 'ioredis';

/** A token bucket: up to "burst" requests at once, and tokens come back at "perSecond". */
export interface Limit {
  burst: number;
  perSecond: number;
}

/**
 * One bucket per caller, a hash of the tokens left and when they were counted. Redis runs a script as a
 * whole, so requests in parallel, or on two servers, can never take the same token.
 */
const SCRIPT = `
local t = redis.call('TIME')                        -- one clock for all servers
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local burst, rate = tonumber(ARGV[1]), tonumber(ARGV[2])
local b = redis.call('HMGET', KEYS[1], 'tokens', 'at')
local tokens, at = tonumber(b[1]) or burst, tonumber(b[2]) or now   -- a new caller starts full
tokens = math.min(burst, tokens + math.max(0, now - at) * rate / 1000)  -- refill
local wait = 0
if tokens >= 1 then tokens = tokens - 1             -- take one
else wait = math.ceil((1 - tokens) / rate) end      -- seconds until one is back
redis.call('HSET', KEYS[1], 'tokens', tokens, 'at', now)
redis.call('PEXPIRE', KEYS[1], math.ceil(burst / rate * 1000))  -- not needed once full again
return { wait, math.floor(tokens) }`;

declare module 'ioredis' {
  interface RedisCommander<Context> {
    takeToken(key: string, burst: number, perSecond: number): Result<[number, number], Context>;
  }
}

export interface Taken {
  /** 0 if the request may go on, otherwise seconds until it may. */
  wait: number;
  remaining: number;
}

/**
 * Takes a token. Null if Redis could not say in time: the caller lets the request through, and Redis is
 * left alone for a while so that not every request pays for the wait.
 */
export function createBucket(
  redis: Redis,
  log: FastifyBaseLogger,
  { timeoutMs = 100, pauseMs = 5_000 }: { timeoutMs?: number; pauseMs?: number } = {},
) {
  // Sends the script's hash, and the script itself only when Redis does not have it.
  redis.defineCommand('takeToken', { numberOfKeys: 1, lua: SCRIPT });
  let pausedUntil = 0;

  return async (key: string, { burst, perSecond }: Limit): Promise<Taken | null> => {
    if (Date.now() < pausedUntil) return null;
    let timer: NodeJS.Timeout | undefined;
    try {
      const late = new Promise<never>((_, reject) => {
        const giveUp = () => reject(new Error('rate limit: Redis did not answer in time'));
        // A process held back by a CPU quota wakes to find the timer due and the answer waiting unread.
        // setImmediate runs after waiting input is read, so an answer that has arrived still counts.
        timer = setTimeout(() => setImmediate(giveUp), timeoutMs);
      });
      const [wait, remaining] = await Promise.race([redis.takeToken(key, burst, perSecond), late]);
      return { wait, remaining };
    } catch (err) {
      // Once per pause, not once per request that was already on its way.
      if (Date.now() >= pausedUntil) log.warn({ err }, 'rate limit skipped');
      pausedUntil = Date.now() + pauseMs;
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
}

import { isIP } from 'node:net';
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify';
import type { Redis, Result } from 'ioredis';
import { AppError, errorSchema } from '../errors.ts';

/** A token bucket: up to "burst" requests at once, and tokens come back at "perSecond". */
export interface Limit {
  burst: number;
  perSecond: number;
}

/**
 * Generous on purpose. An order bucket holds twice the 300 orders of the load test, and a rider pings
 * every 5 s against 5 a second here. A route is limited only if it names one of these, so the payment
 * webhook, the test hooks, offers and accept are never limited.
 */
export const LIMITS = {
  order: { burst: 600, perSecond: 10, by: 'user' },
  ping: { burst: 60, perSecond: 5, by: 'user' },
  // Each login costs a slow password check, so this one is tight. There is no user yet: by address.
  login: { burst: 30, perSecond: 0.2, by: 'ip' },
} as const satisfies Record<string, Limit & { by: 'user' | 'ip' }>;

declare module 'fastify' {
  interface FastifyContextConfig {
    rateLimit?: keyof typeof LIMITS;
  }
  interface FastifyInstance {
    /** Every limited route, as "METHOD /path". */
    limitedRoutes: string[];
  }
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

/** One caller's address. An IPv6 line usually has a whole /64, so that counts as one. */
function network(address: string): string {
  if (isIP(address) === 4) return address;
  // An IPv4 address written as IPv6.
  if (address.includes('.')) return address.slice(address.lastIndexOf(':') + 1);
  const [head, tail] = address.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right];
  return `${groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16)).join(':')}::/64`;
}

/** Only the header the operator named: X-Forwarded-For and the like are whatever the caller typed. */
function callerAddress(request: FastifyRequest, header?: string): string | undefined {
  const value = header ? request.headers[header] : undefined;
  return typeof value === 'string' && isIP(value) ? network(value) : undefined;
}

/** Call after authentication is registered and before the routes. */
export function registerRateLimit(app: FastifyInstance, redis: Redis, { clientIpHeader }: { clientIpHeader?: string }) {
  const take = createBucket(redis, app.log);
  if (!clientIpHeader) app.log.warn('no CLIENT_IP_HEADER: login is not limited per address');

  app.decorate('limitedRoutes', [] as string[]);
  app.addHook('onRoute', (route) => {
    if (!route.config?.rateLimit) return;
    for (const method of [route.method].flat()) app.limitedRoutes.push(`${method} ${route.url}`);
    const schema = route.schema ?? {};
    route.schema = { ...schema, response: { 429: errorSchema, ...(schema.response as object | undefined) } };
  });

  // Before the body is read, so a refused request costs as little as possible.
  app.addHook('onRequest', async (request, reply) => {
    const name = request.routeOptions.config?.rateLimit;
    if (!name) return;
    const limit = LIMITS[name];
    const who = limit.by === 'ip' ? callerAddress(request, clientIpHeader) : request.user.sub;
    if (!who) return;
    const taken = await take(`rl:${name}:${who}`, limit);
    if (!taken) return;
    reply.header('x-ratelimit-limit', limit.burst).header('x-ratelimit-remaining', taken.remaining);
    if (taken.wait > 0) {
      throw new AppError(429, 'RATE_LIMITED', 'Too many requests, slow down', { 'retry-after': String(taken.wait) });
    }
  });
}

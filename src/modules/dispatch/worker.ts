import { Queue, Worker } from 'bullmq';
import type { FastifyBaseLogger } from 'fastify';
import type { Redis, RedisOptions } from 'ioredis';
import type pg from 'pg';
import { expireDue, runPass, stopStale, type PassOptions } from './offers.ts';
import { waitingOrders } from './repo.ts';

const NAME = 'dispatch';
/** One id for every trigger: however many arrive, at most one pass runs and one waits. */
const PASS = 'pass';

export interface DispatchSettings {
  radiusKm: number;
  maxAgeMinutes: number;
}

export interface Dispatcher {
  /** Asks for a pass over the waiting orders. Never blocks and never fails: the timer asks again. */
  trigger: () => void;
  close: () => Promise<void>;
}

/**
 * The queue carries only "look again": orders, offers and timeouts live in Postgres. So nothing is
 * lost if Redis is emptied or the process dies.
 */
export function createDispatcher(
  pool: pg.Pool,
  redis: Redis,
  settings: DispatchSettings,
  log: FastifyBaseLogger,
): Dispatcher {
  const onError = (err: unknown) => log.warn({ err }, 'dispatch error');
  const connect = (options: Partial<RedisOptions>) => redis.duplicate(options).on('error', onError);
  // The API's side fails at once when Redis is away. The worker's side must wait for it instead.
  const producer = connect({});
  const consumer = connect({ maxRetriesPerRequest: null, enableOfflineQueue: true, commandTimeout: undefined });

  const queue = new Queue(NAME, { connection: producer });
  queue.on('error', onError);
  const options: PassOptions = {
    ...settings,
    onError: (err, orderId) => log.warn({ err, orderId }, 'order could not be offered'),
  };
  const worker = new Worker(NAME, () => runPass(pool, redis, options), {
    connection: consumer,
    concurrency: 1,
    // A worker that dies is noticed within seconds rather than half a minute.
    lockDuration: 5_000,
    stalledInterval: 5_000,
  });
  worker.on('error', onError);
  worker.on('failed', (_job, err) => onError(err));

  const trigger = () => {
    if (producer.status !== 'ready') return;
    queue
      .add(PASS, {}, {
        deduplication: { id: PASS, keepLastIfActive: true },
        attempts: 3,
        backoff: { type: 'exponential', delay: 200, jitter: 0.5 },
        removeOnComplete: true,
        removeOnFail: true,
      })
      .catch(onError);
  };
  // A pass cut off by a crash leaves its key behind, which would swallow every new trigger.
  producer.once('ready', () => {
    queue.removeDeduplicationKey(PASS).then(trigger).catch(onError);
  });

  let ticks = 0;
  const tick = async () => {
    const ended = await expireDue(pool, options.onError);
    let waiting = false;
    if (++ticks % 2 === 0) {
      for (const orderId of await stopStale(pool, settings.maxAgeMinutes)) {
        log.warn({ orderId }, 'order waited too long, no longer offered');
      }
      // Catches any trigger that was lost.
      waiting = (await waitingOrders(pool, settings.maxAgeMinutes)).length > 0;
    }
    if (ended > 0 || waiting) trigger();
  };
  let running: Promise<void> | undefined;
  const timer = setInterval(() => {
    running ??= tick()
      .catch(onError)
      .finally(() => {
        running = undefined;
      });
  }, 1_000);

  const close = async () => {
    clearInterval(timer);
    await running;
    // Closing politely needs Redis. Without it, or if it takes too long, just cut the connections.
    const polite = producer.status === 'ready' && consumer.status === 'ready';
    const closing = Promise.all([worker.close(!polite), polite ? queue.close() : undefined]).catch(onError);
    let limit: NodeJS.Timeout | undefined;
    await Promise.race([closing, new Promise((resolve) => (limit = setTimeout(resolve, 3_000)))]);
    clearTimeout(limit);
    producer.disconnect();
    consumer.disconnect();
  };

  return { trigger, close };
}

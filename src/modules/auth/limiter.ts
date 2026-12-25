import { AppError } from '../../errors.ts';

/** Runs at most `maxRunning` jobs at once, queues `maxWaiting` more and refuses the rest. */
export function createLimiter(maxRunning: number, maxWaiting: number) {
  let running = 0;
  const waiting: (() => void)[] = [];

  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (running < maxRunning) running++;
    else if (waiting.length < maxWaiting) await new Promise<void>((resolve) => waiting.push(resolve));
    else throw new AppError(429, 'RATE_LIMITED', 'Too many logins at once, try again', { 'retry-after': '5' });

    try {
      return await work();
    } finally {
      // Hand the slot straight to the next in line, so a newcomer cannot jump the queue.
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}

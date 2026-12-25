import { describe, expect, it } from 'vitest';
import { createLimiter } from '../src/modules/auth/limiter.ts';

describe('login limiter', () => {
  it('runs a few, queues some, refuses the rest and recovers', async () => {
    const limit = createLimiter(2, 1);
    const finish: (() => void)[] = [];
    let started = 0;
    const job = () =>
      limit(() => {
        started++;
        return new Promise<void>((resolve) => finish.push(resolve));
      });

    const accepted = [job(), job(), job()];
    await expect(job()).rejects.toMatchObject({ status: 429, headers: { 'retry-after': '5' } });
    expect(started).toBe(2);

    finish[0]!();
    await accepted[0];
    expect(started).toBe(3);
    finish[1]!();
    finish[2]!();
    await Promise.all(accepted);

    const after = job();
    expect(started).toBe(4);
    finish[3]!();
    await after;
  });

  it('frees the slot when a job fails', async () => {
    const limit = createLimiter(1, 0);
    await expect(limit(async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    await expect(limit(async () => 'ok')).resolves.toBe('ok');
  });
});

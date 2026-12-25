import type { Redis } from 'ioredis';
import type pg from 'pg';
import * as repo from './repo.ts';
import { rememberOnline, savePing, type Point } from './store.ts';

/**
 * A normal ping writes to Redis only; the database hears when a rider comes online. If that write
 * fails, the next ping tries again.
 */
export async function recordPing(
  redis: Redis,
  db: pg.Pool,
  riderId: string,
  point: Point,
  onOnline?: () => void,
): Promise<void> {
  if (!(await savePing(redis, riderId, point))) return;
  await repo.markOnline(db, [riderId]);
  await rememberOnline(redis, riderId);
  onOnline?.();
}

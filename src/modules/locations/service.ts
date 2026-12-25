import type { Redis } from 'ioredis';
import type pg from 'pg';
import * as repo from './repo.ts';
import { savePing, type Point } from './store.ts';

/** A normal ping writes to Redis only; the database hears when a rider comes online. */
export async function recordPing(redis: Redis, db: pg.Pool, riderId: string, point: Point): Promise<void> {
  if (await savePing(redis, riderId, point)) await repo.markOnline(db, [riderId]);
}

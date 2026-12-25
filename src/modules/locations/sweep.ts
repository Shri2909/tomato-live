import type { Redis } from 'ioredis';
import type pg from 'pg';
import * as repo from './repo.ts';
import { forgetOnline, listedOnline, OFFLINE_AFTER_MS, removeSilent, silentRiders, unknownRiders } from './store.ts';

/**
 * Takes riders offline after 60 s without a ping. The database is told first and Redis is cleared
 * second, so if the database write fails the riders are still listed at the next sweep.
 */
export function createSweeper(redis: Redis, db: pg.Pool) {
  // Online in the database but unknown to Redis, and since when. Redis may just have lost its data,
  // so they get 60 s to ping again.
  let missing = new Map<string, number>();

  return async (now = Date.now()): Promise<void> => {
    // Redis first, then the database: a rider listed there was written to the database before this read.
    const listed = await listedOnline(redis);
    const online = await repo.onlineRiderIds(db);
    // Listed as online but offline in the database: an earlier sweep was cut off half way (the
    // server died, or Redis failed). Left alone, their pings would never reach the database again.
    const known = new Set(online);
    await forgetOnline(redis, listed.filter((id) => !known.has(id)));

    const lost = await unknownRiders(redis, online);
    missing = new Map(lost.map((id) => [id, missing.get(id) ?? now]));
    const longMissing = lost.filter((id) => now - missing.get(id)! >= OFFLINE_AFTER_MS);

    const offline = [...(await silentRiders(redis, now)), ...longMissing];
    if (offline.length === 0) return;
    await repo.markOffline(db, offline);
    // Anyone who pinged while we were writing goes back online.
    const returned = await removeSilent(redis, offline, now);
    if (returned.length > 0) await repo.markOnline(db, returned);
  };
}

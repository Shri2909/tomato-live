import type pg from 'pg';

/** Changes nothing if the rider is already online, or unknown. */
export async function markOnline(db: pg.Pool, riderIds: string[]) {
  await db.query('UPDATE riders SET is_online = true, offline_since = NULL WHERE id = ANY($1::uuid[]) AND NOT is_online', [
    riderIds,
  ]);
}

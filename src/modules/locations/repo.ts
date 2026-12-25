import type pg from 'pg';

/** Changes nothing if the rider is already online, or unknown. */
export async function markOnline(db: pg.Pool, riderIds: string[]) {
  await db.query('UPDATE riders SET is_online = true, offline_since = NULL WHERE id = ANY($1::uuid[]) AND NOT is_online', [
    riderIds,
  ]);
}

export async function markOffline(db: pg.Pool, riderIds: string[]) {
  await db.query('UPDATE riders SET is_online = false, offline_since = now() WHERE id = ANY($1::uuid[]) AND is_online', [
    riderIds,
  ]);
}

export async function onlineRiderIds(db: pg.Pool): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>('SELECT id FROM riders WHERE is_online');
  return rows.map((row) => row.id);
}

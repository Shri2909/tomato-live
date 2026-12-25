import type pg from 'pg';
import type { Role } from '../../plugins/auth.ts';

/** Bulk inserts: one statement per table, however many rows. */
export async function insertUsers(client: pg.PoolClient, role: Role, count: number): Promise<string[]> {
  const { rows } = await client.query<{ id: string }>(
    'INSERT INTO users (role) SELECT $1 FROM generate_series(1, $2::int) RETURNING id',
    [role, count],
  );
  return rows.map((row) => row.id);
}

export async function insertRestaurants(client: pg.PoolClient, ids: string[], lats: number[], lngs: number[]) {
  await client.query(
    'INSERT INTO restaurants (id, lat, lng) SELECT * FROM unnest($1::uuid[], $2::float8[], $3::float8[])',
    [ids, lats, lngs],
  );
}

export async function insertRiders(client: pg.PoolClient, ids: string[], capacity: number) {
  await client.query('INSERT INTO riders (id, capacity) SELECT unnest($1::uuid[]), $2::int', [ids, capacity]);
}

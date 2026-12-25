import type pg from 'pg';
import type { Role } from '../../plugins/auth.ts';

export interface StoredUser {
  id: string;
  role: Role;
  email: string;
  password_hash: string | null;
}

type Db = pg.Pool | pg.PoolClient;

export async function findUsersByEmail(db: Db, emails: string[]): Promise<StoredUser[]> {
  const { rows } = await db.query<StoredUser>(
    'SELECT id, role, email, password_hash FROM users WHERE email = ANY($1::text[])',
    [emails],
  );
  return rows;
}

/** Returns the new id, or undefined if the email is already taken. */
export async function insertUser(db: Db, role: Role, email: string, passwordHash: string): Promise<string | undefined> {
  const { rows } = await db.query<{ id: string }>(
    'INSERT INTO users (role, email, password_hash) VALUES ($1, $2, $3) ON CONFLICT (email) DO NOTHING RETURNING id',
    [role, email, passwordHash],
  );
  return rows[0]?.id;
}

export async function setPasswordHash(db: Db, id: string, passwordHash: string): Promise<void> {
  await db.query('UPDATE users SET password_hash = $2 WHERE id = $1', [id, passwordHash]);
}

export async function insertRestaurant(db: Db, id: string, at: { lat: number; lng: number }): Promise<void> {
  await db.query('INSERT INTO restaurants (id, lat, lng) VALUES ($1, $2, $3)', [id, at.lat, at.lng]);
}

export async function insertRider(db: Db, id: string): Promise<void> {
  await db.query('INSERT INTO riders (id) VALUES ($1)', [id]);
}

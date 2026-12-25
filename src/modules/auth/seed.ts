import type pg from 'pg';
import { withTransaction } from '../../db/pool.ts';
import type { Role } from '../../plugins/auth.ts';
import { hashPassword, verifyPassword } from './password.ts';
import { findUsersByEmail, insertRestaurant, insertRider, insertUser, setPasswordHash } from './repo.ts';

export const ADMIN_EMAIL = 'admin@tomato.test';
export const DEMO_RESTAURANT_LOCATION = { lat: 12.9716, lng: 77.5946 };

/** Public demo logins, listed in the README. The admin password comes from the environment. */
export const DEMO_ACCOUNTS = [
  { role: 'customer', email: 'customer@tomato.test', password: 'tomato-demo-customer-2026' },
  { role: 'restaurant', email: 'restaurant@tomato.test', password: 'tomato-demo-restaurant-2026' },
  { role: 'rider', email: 'rider@tomato.test', password: 'tomato-demo-rider-2026' },
] as const;

/** Safe to run on every boot, and on two instances at once. */
export async function seedAccounts(pool: pg.Pool, adminPassword: string): Promise<void> {
  const accounts = [{ role: 'admin', email: ADMIN_EMAIL, password: adminPassword } as const, ...DEMO_ACCOUNTS];
  const existing = await findUsersByEmail(
    pool,
    accounts.map((account) => account.email),
  );

  // Hashing is slow on a small CPU, so it happens before the transaction opens.
  const missing: { role: Role; email: string; hash: string }[] = [];
  for (const account of accounts) {
    if (existing.some((user) => user.email === account.email)) continue;
    missing.push({ role: account.role, email: account.email, hash: await hashPassword(account.password) });
  }
  await withTransaction(pool, async (client) => {
    for (const { role, email, hash } of missing) {
      const id = await insertUser(client, role, email, hash);
      if (!id) continue;
      if (role === 'restaurant') await insertRestaurant(client, id, DEMO_RESTAURANT_LOCATION);
      if (role === 'rider') await insertRider(client, id);
    }
  });

  // A changed ADMIN_PASSWORD takes effect on the next boot.
  const admin = existing.find((user) => user.email === ADMIN_EMAIL);
  if (admin && !(await verifyPassword(adminPassword, admin.password_hash ?? ''))) {
    await setPasswordHash(pool, admin.id, await hashPassword(adminPassword));
  }
}

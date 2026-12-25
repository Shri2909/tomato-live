import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { createLimiter } from './limiter.ts';
import { hashPassword, verifyPassword } from './password.ts';
import { findUsersByEmail } from './repo.ts';

export async function createCredentialCheck(db: pg.Pool) {
  // Each check costs memory and CPU, so a flood of logins must not starve everything else.
  const limit = createLimiter(2, 20);
  // Checked when there is no such user, so timing does not reveal which emails exist.
  const dummyHash = await hashPassword(randomBytes(32).toString('base64url'));

  return async (email: string, password: string) => {
    const [user] = await findUsersByEmail(db, [email]);
    const matches = await limit(() => verifyPassword(password, user?.password_hash ?? dummyHash));
    return { userId: user?.id, user: matches && user?.password_hash ? user : null };
  };
}

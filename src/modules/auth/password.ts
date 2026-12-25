import { argon2, randomBytes, timingSafeEqual, type Argon2Parameters } from 'node:crypto';

// OWASP Password Storage: Argon2id with at least 19 MiB, 2 passes, 1 lane.
const MEMORY_KIB = 19_456;
const PASSES = 2;
const PARALLELISM = 1;
const SALT_BYTES = 16;
const HASH_BYTES = 32;

const derive = (parameters: Argon2Parameters) =>
  new Promise<Buffer>((resolve, reject) => {
    argon2('argon2id', parameters, (error, hash) => (error ? reject(error) : resolve(hash)));
  });

/** Stored as argon2id$memory$passes$parallelism$salt$hash, so the settings can be raised later. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const hash = await derive({
    message: password,
    nonce: salt,
    memory: MEMORY_KIB,
    passes: PASSES,
    parallelism: PARALLELISM,
    tagLength: HASH_BYTES,
  });
  const settings = [MEMORY_KIB, PASSES, PARALLELISM].join('$');
  return `argon2id$${settings}$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}

const FORMAT = /^argon2id\$(\d+)\$(\d+)\$(\d+)\$([\w-]+)\$([\w-]+)$/;

/** False for a wrong password and for a stored value we cannot read. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const match = FORMAT.exec(stored);
  if (!match) return false;
  const [, memory = '', passes = '', parallelism = '', salt = '', hash = ''] = match;
  const expected = Buffer.from(hash, 'base64url');
  if (expected.length !== HASH_BYTES) return false;
  const actual = await derive({
    message: password,
    nonce: Buffer.from(salt, 'base64url'),
    memory: Number(memory),
    passes: Number(passes),
    parallelism: Number(parallelism),
    tagLength: HASH_BYTES,
  });
  return timingSafeEqual(actual, expected);
}

import { describe, expect, it } from 'vitest';
import { parseId } from '../src/ids.ts';
import { hashPassword, verifyPassword } from '../src/modules/auth/password.ts';

describe('password hashing', () => {
  it('accepts the right password and rejects others', async () => {
    const stored = await hashPassword('correct horse battery');
    expect(stored).toMatch(/^argon2id\$19456\$2\$1\$[\w-]{22}\$[\w-]{43}$/);
    expect(await verifyPassword('correct horse battery', stored)).toBe(true);
    expect(await verifyPassword('correct horse batterz', stored)).toBe(false);
    expect(await verifyPassword('correct horse battery ', stored)).toBe(false);
  });

  it('salts every hash', async () => {
    expect(await hashPassword('same password here')).not.toBe(await hashPassword('same password here'));
  });

  it('answers false, not an error, for a stored value it cannot read', async () => {
    for (const stored of ['', 'plain', 'argon2id$19456$2$1$c2FsdHNhbHRzYWx0c2FsdA$c2hvcnQ']) {
      expect(await verifyPassword('anything', stored)).toBe(false);
    }
  });
});

describe('parseId', () => {
  it('passes a uuid and answers 404 for anything else', () => {
    const id = '3f2b8c1e-9a4d-4e7b-8f21-5c6d7e8f9a0b';
    expect(parseId(id)).toBe(id);
    for (const bad of ['1', 'abc', `${id}'`, '']) expect(() => parseId(bad)).toThrow('Not found');
  });
});

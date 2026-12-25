import { createHmac } from 'node:crypto';
import { Writable } from 'node:stream';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { createLogger } from '../src/logger.ts';
import { ROLES, type Access, type Role } from '../src/plugins/auth.ts';

const secret = 'x'.repeat(32);
const sub = '3f2b8c1e-9a4d-4e7b-8f21-5c6d7e8f9a0b';
let logs = '';
const sink = new Writable({
  write(chunk, _encoding, done) {
    logs += String(chunk);
    done();
  },
});
let app: Awaited<ReturnType<typeof buildApp>>;

// One route per kind of access. `undeclared` forgot to say who may call it.
const routes: Record<string, Access | undefined> = {
  public: 'public',
  customer: ['customer'],
  staff: ['restaurant', 'rider', 'admin'],
  undeclared: undefined,
};

beforeAll(async () => {
  const checks = { db: async () => {}, redis: async () => {} };
  app = await buildApp({ logger: createLogger('info', sink), checks, jwtSecret: secret, webhookSecret: 'whsec_dummy_for_tests', db: new pg.Pool() });
  for (const [name, access] of Object.entries(routes)) {
    app.post(`/t/${name}`, { config: access ? { access } : {} }, async (request) => ({ user: request.user ?? null }));
  }
  await app.ready();
});
afterAll(() => app.close());

const call = (name: string, authorization?: string, payload = '{}') =>
  app.inject({
    method: 'POST',
    url: `/t/${name}`,
    payload,
    headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) },
  });
const bearer = (role: Role) => `Bearer ${app.jwt.sign({ sub, role })}`;

const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);
/** A token built by hand, so tests can get every detail wrong. */
function forge(claims: object, { alg = 'HS256', key = secret } = {}) {
  const body = `${part({ alg, typ: 'JWT' })}.${part(claims)}`;
  const hash = alg === 'HS512' ? 'sha512' : 'sha256';
  return `${body}.${alg === 'none' ? '' : createHmac(hash, key).update(body).digest('base64url')}`;
}
const good = () => ({ sub, role: 'customer', iat: now(), exp: now() + 60 });

describe('permission matrix', () => {
  // Expected status for: no token, then each role in ROLES order.
  it.each([
    ['public', [200, 200, 200, 200, 200]],
    ['customer', [401, 200, 403, 403, 403]],
    ['staff', [401, 403, 200, 200, 200]],
    ['undeclared', [401, 403, 403, 403, 403]],
  ])('%s', async (name, expected) => {
    const callers = [undefined, ...ROLES.map(bearer)];
    const statuses = await Promise.all(callers.map(async (token) => (await call(name, token)).statusCode));
    expect(statuses).toEqual(expected);
  });

  it('gives the route the caller and nothing more', async () => {
    const { user } = (await call('customer', bearer('customer'))).json();
    expect(user).toMatchObject({ sub, role: 'customer' });
    expect(Object.keys(user).sort()).toEqual(['exp', 'iat', 'role', 'sub']);
    expect(user.exp - user.iat).toBe(7 * 24 * 60 * 60);
  });

  it('shows in the docs exactly which routes need a token', async () => {
    const { paths } = (await app.inject('/docs/json')).json();
    expect(paths['/t/customer'].post.security).toEqual([{ bearerAuth: [] }]);
    expect(Object.keys(paths['/t/customer'].post.responses)).toEqual(expect.arrayContaining(['401', '403']));
    expect(paths['/t/public'].post.security).toBeUndefined();
    expect(paths['/api/auth/login'].post.security).toBeUndefined();
    const body = paths['/api/auth/login'].post.requestBody.content['application/json'].schema;
    expect(body.properties.email.example).toBe('customer@tomato.test');
  });

  it('checks the token before reading the body', async () => {
    expect((await call('customer', undefined, '{')).statusCode).toBe(401);
  });

  it('leaves unknown routes as 404 and the docs open', async () => {
    expect((await app.inject('/nope')).statusCode).toBe(404);
    for (const url of ['/docs', '/docs/json', '/health']) expect((await app.inject(url)).statusCode).toBeLessThan(400);
  });
});

describe('bad tokens', () => {
  it('accepts the hand-built token when nothing is wrong', async () => {
    expect((await call('customer', `Bearer ${forge(good())}`)).statusCode).toBe(200);
  });

  it.each([
    ['not a token', () => 'Bearer nonsense'],
    ['no scheme', () => forge(good())],
    ['other scheme', () => `Basic ${forge(good())}`],
    ['extra space', () => `Bearer  ${forge(good())}`],
    ['alg none', () => `Bearer ${forge(good(), { alg: 'none' })}`],
    ['other algorithm', () => `Bearer ${forge(good(), { alg: 'HS512' })}`],
    ['wrong secret', () => `Bearer ${forge(good(), { key: 'y'.repeat(32) })}`],
    ['expired', () => `Bearer ${forge({ ...good(), exp: now() - 10 })}`],
    ['no expiry', () => `Bearer ${forge({ sub, role: 'customer' })}`],
    ['unknown role', () => `Bearer ${forge({ ...good(), role: 'root' })}`],
    ['subject is not an id', () => `Bearer ${forge({ ...good(), sub: "1' OR '1'='1" })}`],
  ])('%s → 401', async (_name, header) => {
    const response = await call('customer', header());
    expect(response.statusCode).toBe(401);
    expect(response.headers['www-authenticate']).toBe('Bearer');
    expect(response.json().error.code).toBe('UNAUTHENTICATED');
  });

  it('never writes a token to the logs', async () => {
    const token = forge(good(), { key: 'y'.repeat(32) });
    await call('customer', `Bearer ${token}`);
    expect(logs).toContain('token rejected');
    expect(logs).not.toContain(token.split('.')[2]);
  });
});

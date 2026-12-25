import { Writable } from 'node:stream';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { migrate } from '../src/db/migrate.ts';
import { createPool } from '../src/db/pool.ts';
import { createLogger } from '../src/logger.ts';
import { ADMIN_EMAIL, DEMO_ACCOUNTS, DEMO_RESTAURANT_LOCATION, seedAccounts } from '../src/modules/auth/seed.ts';

const adminPassword = 'an-admin-password-for-tests';
const checks = { db: async () => {}, redis: async () => {} };
let logs = '';
const sink = new Writable({
  write(chunk, _encoding, done) {
    logs += String(chunk);
    done();
  },
});
let postgres: StartedPostgreSqlContainer;
let pool: pg.Pool;
let app: Awaited<ReturnType<typeof buildApp>>;

beforeAll(async () => {
  postgres = await new PostgreSqlContainer('postgres:18-alpine').start();
  await migrate(postgres.getConnectionUri());
  pool = createPool(postgres.getConnectionUri(), createLogger('silent'));
  // Two instances booting at the same moment.
  await Promise.all([seedAccounts(pool, adminPassword), seedAccounts(pool, adminPassword)]);
  app = await buildApp({ logger: createLogger('info', sink), checks, jwtSecret: 'x'.repeat(32), webhookSecret: 'whsec_dummy_for_tests', db: pool });
  await app.ready();
}, 300_000);

afterAll(async () => {
  await app?.close();
  await pool?.end();
  await postgres?.stop();
});

const login = (body: object) => app.inject({ method: 'POST', url: '/api/auth/login', payload: body });
const count = async (sql: string) => (await pool.query(`SELECT count(*)::int AS n FROM ${sql}`)).rows[0].n;
const admin = { role: 'admin', email: ADMIN_EMAIL, password: adminPassword };

describe('seed', () => {
  it('creates one account per role, however often it runs', async () => {
    await seedAccounts(pool, adminPassword);
    expect(await count('users')).toBe(4);
    expect(await count('riders WHERE capacity = 2 AND load = 0 AND NOT is_online')).toBe(1);
    const { rows } = await pool.query('SELECT lat, lng FROM restaurants');
    expect(rows).toEqual([DEMO_RESTAURANT_LOCATION]);
  });
});

describe('login', () => {
  it.each([admin, ...DEMO_ACCOUNTS])('works for the $role', async ({ role, email, password }) => {
    const response = await login({ email, password });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(Object.keys(body)).toEqual(['token', 'user']);
    expect(Object.keys(body.user)).toEqual(['id', 'role']);
    expect(body.user.role).toBe(role);
    expect(app.jwt.verify(body.token)).toMatchObject({ sub: body.user.id, role });
  });

  it('ignores letter case in the email and any role sent by the caller', async () => {
    const { password } = DEMO_ACCOUNTS[0];
    const response = await login({ email: '  Customer@Tomato.TEST ', password, role: 'admin' });
    expect(response.json().user.role).toBe('customer');
  });

  it('answers a wrong password and an unknown email identically', async () => {
    const wrong = await login({ email: ADMIN_EMAIL, password: 'not the password' });
    const unknown = await login({ email: 'nobody@tomato.test', password: 'not the password' });
    expect(wrong.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(unknown.body).toBe(wrong.body);
    expect(wrong.json().error.code).toBe('INVALID_CREDENTIALS');
    expect(wrong.headers['www-authenticate']).toBe('Bearer');
  });

  it.each([
    ['nothing', {}],
    ['a long password', { email: ADMIN_EMAIL, password: 'p'.repeat(129) }],
    ['a long email', { email: `${'a'.repeat(250)}@x.io`, password: 'p' }],
    ['a NUL in the email', { email: 'a\u0000b@tomato.test', password: 'p' }],
    ['a number for a password', { email: ADMIN_EMAIL, password: 1 }],
  ])('rejects %s with 400', async (_name, body) => {
    const response = await login(body);
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('refuses a flood with 429 and keeps serving', async () => {
    const attempts = Array.from({ length: 80 }, () => login({ email: ADMIN_EMAIL, password: 'guess' }));
    const responses = await Promise.all(attempts);
    const refused = responses.filter((response) => response.statusCode === 429);
    expect(refused.length).toBeGreaterThan(0);
    expect(refused[0]!.headers['retry-after']).toBe('5');
    expect(responses.every((response) => [401, 429].includes(response.statusCode))).toBe(true);
    expect((await login(admin)).statusCode).toBe(200);
  });

  it('picks up a changed admin password on the next boot', async () => {
    await seedAccounts(pool, 'a-second-admin-password');
    expect((await login(admin)).statusCode).toBe(401);
    expect((await login({ ...admin, password: 'a-second-admin-password' })).statusCode).toBe(200);
  });

  it('answers 503, not 401, when the database is unreachable', async () => {
    const down = new pg.Pool({ connectionString: 'postgres://u:p@127.0.0.1:1/db' });
    const broken = await buildApp({ logger: createLogger('silent'), checks, jwtSecret: 'x'.repeat(32), webhookSecret: 'whsec_dummy_for_tests', db: down });
    const response = await broken.inject({ method: 'POST', url: '/api/auth/login', payload: admin });
    expect(response.statusCode).toBe(503);
    await broken.close();
  });

  it('never logs an email, password or token', async () => {
    const { token } = (await login({ email: DEMO_ACCOUNTS[0].email, password: DEMO_ACCOUNTS[0].password })).json();
    expect(logs).toContain('login succeeded');
    expect(logs).toContain('login failed');
    for (const secret of [adminPassword, DEMO_ACCOUNTS[0].password, '@tomato', token]) {
      expect(logs).not.toContain(secret);
    }
  });
});

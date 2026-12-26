import { Writable } from 'node:stream';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildApp } from '../src/app.ts';
import { createLogger } from '../src/logger.ts';

let logs = '';
const sink = new Writable({
  write(chunk, _encoding, done) {
    logs += String(chunk);
    done();
  },
});
const checks = { db: async () => {}, redis: async () => {} };
const failWith = (code: string) => Object.assign(new Error('secret database detail'), { code });

let app: Awaited<ReturnType<typeof buildApp>>;

beforeAll(async () => {
  app = await buildApp({ logger: createLogger('info', sink), checks, jwtSecret: 'x'.repeat(32), webhookSecret: 'whsec_dummy_for_tests', db: new pg.Pool() });
  // Test-only routes: they inherit the root parser, validators and error handler.
  const config = { access: 'public' as const };
  app.post('/t/echo', { config, schema: { body: z.object({ n: z.number().optional() }) } }, async (request) => request.body);
  app.get('/t/fail/:code', { config }, async (request) => {
    throw failWith((request.params as { code: string }).code);
  });
  app.get('/t/strip', { config, schema: { response: { 200: z.object({ id: z.string() }) } } }, async () => ({
    id: '1',
    password_hash: 'leak',
  }));
  await app.ready();
});
afterAll(() => app.close());

const post = (payload: string, type = 'application/json') =>
  app.inject({ method: 'POST', url: '/t/echo', payload, headers: { 'content-type': type } });

describe('the root address', () => {
  it('sends a visitor to the API docs, without a token', async () => {
    const response = await app.inject('/');
    expect([response.statusCode, response.headers.location]).toEqual([302, '/docs']);
  });
});

describe('one error format', () => {
  it.each([
    ['unknown route', () => app.inject('/nope'), 404, 'NOT_FOUND'],
    ['malformed URL', () => app.inject('/%c0'), 400, 'VALIDATION_ERROR'],
    ['wrong field type', () => post('{"n":"a"}'), 400, 'VALIDATION_ERROR'],
    ['broken JSON', () => post('{'), 400, 'VALIDATION_ERROR'],
    ['prototype poisoning', () => post('{"__proto__":{"a":1}}'), 400, 'VALIDATION_ERROR'],
    ['body too large', () => post(`{"x":"${'a'.repeat(70_000)}"}`), 413, 'PAYLOAD_TOO_LARGE'],
    ['unsupported media type', () => post('<a/>', 'application/xml'), 415, 'UNSUPPORTED_MEDIA_TYPE'],
    ['unique violation', () => app.inject('/t/fail/23505'), 409, 'CONFLICT'],
    ['lock timeout', () => app.inject('/t/fail/55P03'), 503, 'UNAVAILABLE'],
    ['database down', () => app.inject('/t/fail/ECONNREFUSED'), 503, 'UNAVAILABLE'],
    ['bug', () => app.inject('/t/fail/XX000'), 500, 'INTERNAL'],
    ['unstorable text', () => app.inject('/t/fail/22021'), 400, 'VALIDATION_ERROR'],
  ])('%s', async (_name, send, status, code) => {
    const response = await send();
    expect(response.statusCode).toBe(status);
    expect(Object.keys(response.json())).toEqual(['error']);
    expect(response.json().error.code).toBe(code);
    expect(response.body).not.toContain('secret database detail');
  });

  it('accepts an empty body sent as JSON', async () => {
    const response = await post('');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({});
  });
});

describe('responses and docs', () => {
  it('drops fields that are not in the response schema', async () => {
    expect((await app.inject('/t/strip')).json()).toEqual({ id: '1' });
  });

  it('reports health with safe headers', async () => {
    const response = await app.inject('/health');
    expect(response.json()).toEqual({ ok: true });
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['strict-transport-security']).toBe('max-age=31536000');
    expect((await app.inject('/health/ready')).statusCode).toBe(200);
  });

  it('serves OpenAPI at /docs with every route listed', async () => {
    const page = await app.inject('/docs');
    expect(page.statusCode).toBeLessThan(400);
    const spec = (await app.inject('/docs/json')).json();
    expect(Object.keys(spec.paths)).toEqual(expect.arrayContaining(['/health', '/health/ready']));
    expect(spec.components.securitySchemes.bearerAuth.scheme).toBe('bearer');
  });
});

describe('logs', () => {
  it('never contains a token or authorization header', async () => {
    await app.inject({ url: '/health?token=abc.secret.token', headers: { authorization: 'Bearer header-secret' } });
    await app.inject({ url: '/nope?token=abc.secret.token' });
    expect(logs).toContain('token=[redacted]');
    expect(logs).not.toContain('abc.secret.token');
    expect(logs).not.toContain('header-secret');
  });
});

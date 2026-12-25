import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp, type AppDeps } from '../src/app.ts';
import { createLogger } from '../src/logger.ts';

const sockets: net.Socket[] = [];
let app: Awaited<ReturnType<typeof buildApp>> | undefined;

async function start(timeouts: Partial<AppDeps>) {
  app = await buildApp({
    logger: createLogger('silent'),
    checks: { db: async () => {}, redis: async () => {} },
    jwtSecret: 'x'.repeat(32),
    webhookSecret: 'whsec_dummy_for_tests',
    db: new pg.Pool(),
    ...timeouts,
  });
  app.get('/t/slow', { config: { access: 'public' } }, async () => {
    await sleep(1_500);
    return { done: true };
  });
  // Shaped like order tracking: server-sent events, with a long silence in the middle.
  app.get('/t/stream/:events', { config: { access: 'public' } }, async (request, reply) => {
    const total = Number((request.params as { events: string }).events);
    reply.hijack();
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream' });
    for (let i = 1; i <= total && !reply.raw.destroyed; i++) {
      await sleep(i === 3 ? 2_000 : 100);
      reply.raw.write(`data: ${i}\n\n`);
    }
    reply.raw.end();
  });
  return app.listen({ host: '127.0.0.1', port: 0 });
}

/** Promises 100 body bytes, sends one, then goes quiet. Resolves with whatever the server said. */
function stall(address: string) {
  const socket = net.connect(Number(new URL(address).port), '127.0.0.1', () => {
    socket.write('POST /api/auth/login HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{');
  });
  sockets.push(socket);
  let reply = '';
  socket.on('data', (chunk) => (reply += String(chunk)));
  socket.on('error', () => {});
  return new Promise<string>((resolve) => socket.on('close', () => resolve(reply)));
}

const within = (ms: number, work: Promise<unknown>) =>
  Promise.race([work, sleep(ms, 'still waiting', { ref: false })]);

afterEach(async () => {
  sockets.splice(0).forEach((socket) => socket.destroy());
  await app?.close();
});

describe('slow and stalled requests', () => {
  it('ends a request that stops arriving', async () => {
    const address = await start({ requestTimeoutMs: 500 });
    expect(await within(3_000, stall(address))).toMatch(/^HTTP\/1\.1 408 /);
  });

  it('shuts down even while a request is stalled', async () => {
    const address = await start({ shutdownGraceMs: 500 });
    void stall(address);
    await sleep(200);
    expect(await within(3_000, app!.close())).not.toBe('still waiting');
  });

  it('does not cut a response that takes longer than the request timeout', async () => {
    const address = await start({ requestTimeoutMs: 500 });
    expect(await (await fetch(`${address}/t/slow`)).json()).toEqual({ done: true });
  });

  it('lets a request already running finish during shutdown', async () => {
    const address = await start({ shutdownGraceMs: 3_000 });
    const response = fetch(`${address}/t/slow`).then((r) => r.json());
    await sleep(200);
    await app!.close();
    expect(await response).toEqual({ done: true });
  });
});

describe('long-lived streams', () => {
  it('outlive the request timeout, even while silent', async () => {
    const address = await start({ requestTimeoutMs: 500 });
    const started = Date.now();
    const text = await (await fetch(`${address}/t/stream/6`)).text();
    expect(Date.now() - started).toBeGreaterThan(2_000);
    expect(text).toBe([1, 2, 3, 4, 5, 6].map((i) => `data: ${i}\n\n`).join(''));
  });

  it('are cut when the shutdown grace ends, so a deploy is not blocked', async () => {
    const address = await start({ shutdownGraceMs: 500 });
    const response = await fetch(`${address}/t/stream/100000`);
    const cut = response.text().then(
      () => 'ended',
      () => 'cut',
    );
    expect(await within(3_000, app!.close())).not.toBe('still waiting');
    expect(await cut).toBe('cut');
  });
});

/** Writes raw bytes and collects everything until the server closes the connection. */
function send(address: string, bytes: string) {
  const socket = net.connect(Number(new URL(address).port), '127.0.0.1', () => socket.write(bytes));
  sockets.push(socket);
  let reply = '';
  socket.on('data', (chunk) => (reply += String(chunk)));
  socket.on('error', () => {});
  const closed = new Promise<string>((resolve) => socket.on('close', () => resolve(reply)));
  return { socket, closed };
}

const lastBody = (reply: unknown) => JSON.parse(String(reply).split('\r\n\r\n').at(-1)!);
const ours = (code: string) => ({ error: { code, message: expect.any(String) } });

describe('one error format, also outside the routes', () => {
  it.each([
    ['a request that is not HTTP', 'NOT HTTP\r\n\r\n', 400, 'BAD_REQUEST'],
    ['oversized headers', `GET /health HTTP/1.1\r\nHost: x\r\nX-Big: ${'a'.repeat(20_000)}\r\n\r\n`, 431, 'HEADERS_TOO_LARGE'],
    ['a request that stops arriving', 'GET /health HTTP/1.1\r\nHost: x\r\n', 408, 'REQUEST_TIMEOUT'],
  ])('%s', async (_name, bytes, status, code) => {
    const address = await start({ requestTimeoutMs: 500 });
    const reply = await within(3_000, send(address, bytes).closed);
    expect(reply).toMatch(new RegExp(`^HTTP/1\\.1 ${status} `));
    expect(lastBody(reply)).toEqual(ours(code));
  });

  it('a request that arrives while the server is draining', async () => {
    const address = await start({ shutdownGraceMs: 4_000 });
    const { socket, closed } = send(address, 'GET /t/slow HTTP/1.1\r\nHost: x\r\n\r\n');
    await sleep(200);
    const closing = app!.close();
    await sleep(100);
    socket.write('GET /health HTTP/1.1\r\nHost: x\r\n\r\n');
    const reply = String(await within(5_000, closed));
    await closing;
    expect(reply).toContain('{"done":true}');
    expect(reply).toContain('HTTP/1.1 503 ');
    expect(lastBody(reply)).toEqual(ours('UNAVAILABLE'));
  });
});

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
    db: new pg.Pool(),
    ...timeouts,
  });
  app.get('/t/slow', { config: { access: 'public' } }, async () => {
    await sleep(1_500);
    return { done: true };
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

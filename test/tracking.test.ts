import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { createLogger, scrubUrl } from '../src/logger.ts';
import { createRedis } from '../src/redis.ts';
import { sign } from '../src/modules/payments/signature.ts';
import { NEAR, startApp, WEBHOOK_SECRET, type TestApp } from './helpers/app.ts';
import { north, startValkey, world } from './helpers/dispatch.ts';

let valkey: Awaited<ReturnType<typeof startValkey>>;
let t: TestApp;
let w: ReturnType<typeof world>;
let base: string;
const streams: { close: () => void }[] = [];

const listen = async (app: TestApp['app']) => {
  await app.listen({ host: '127.0.0.1', port: 0 });
  return `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
};

beforeAll(async () => {
  valkey = await startValkey();
  // The refresh is far off, so whatever arrives in these tests arrived because it was published.
  t = await startApp(createLogger('silent'), { redis: valkey.redis, trackMs: 60_000 });
  base = await listen(t.app);
  w = world(t, valkey.redis);
}, 300_000);
beforeEach(() => w.reset());
afterEach(() => streams.splice(0).forEach((stream) => stream.close()));
afterAll(async () => {
  await t?.stop();
  await valkey?.stop();
});

interface Message {
  type: string;
  status: string;
  payment_status: string;
  rider_id: string | null;
  rider_location: { lat: number; lng: number } | null;
  eta_seconds: number | null;
  eta_basis: string | null;
  stale: boolean;
  version: number;
  order_id: string;
}

/** A tracking stream read as a client would: blocks split on blank lines, "data:" lines parsed. */
async function subscribe(url: string, headers: Record<string, string> = {}) {
  const abort = new AbortController();
  const response = await fetch(url, { headers, signal: abort.signal });
  const messages: Message[] = [];
  const state = { ended: false, text: '' };
  let taken = 0;
  if (response.status === 200 && response.body) {
    void (async () => {
      let rest = '';
      for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
        state.text += chunk;
        const blocks = (rest + chunk).split('\n\n');
        rest = blocks.pop()!;
        for (const block of blocks) {
          const data = block.split('\n').find((line) => line.startsWith('data: '));
          if (data) messages.push(JSON.parse(data.slice(6)) as Message);
        }
      }
      state.ended = true;
    })().catch(() => {});
  }
  const until = async (done: () => boolean, ms: number) => {
    for (const end = Date.now() + ms; !done(); await sleep(10)) {
      if (Date.now() > end) throw new Error(`nothing after ${ms} ms; got ${state.text}`);
    }
  };
  const stream = {
    response,
    messages,
    state,
    next: async (ms = 3_000) => {
      await until(() => messages.length > taken, ms);
      return messages[taken++]!;
    },
    ended: () => until(() => state.ended, 3_000),
    close: () => abort.abort(),
  };
  streams.push(stream);
  return stream;
}
type Stream = Awaited<ReturnType<typeof subscribe>>;

const track = (orderId: string, userId: string, headers: Record<string, string> = {}) =>
  subscribe(`${base}/api/orders/${orderId}/track`, { ...t.bearer(userId, 'customer'), ...headers });

type Who = Awaited<ReturnType<typeof w.place>>;

const place = async (who: Who, delivery = north(2)) =>
  (
    await t.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { ...t.bearer(who.customer, 'customer'), 'idempotency-key': randomUUID() },
      payload: { restaurant_id: who.restaurant, delivery_location: delivery },
    })
  ).json().id as string;

const pay = async (orderId: string) => {
  const body = JSON.stringify({ id: randomUUID(), type: 'payment.succeeded', data: { order_id: orderId, amount: 100 } });
  const at = Math.floor(Date.now() / 1000);
  const response = await t.app.inject({
    method: 'POST',
    url: '/api/payments/webhook',
    headers: {
      'content-type': 'application/json',
      'x-signature': `t=${at},v1=${sign(WEBHOOK_SECRET, at, Buffer.from(body))}`,
    },
    payload: body,
  });
  expect(response.statusCode).toBe(200);
};

const setStatus = async (orderId: string, role: 'restaurant' | 'rider' | 'customer', id: string, status: string) => {
  const response = await t.app.inject({
    method: 'POST',
    url: `/api/orders/${orderId}/status`,
    headers: t.bearer(id, role),
    payload: { status },
  });
  expect(response.statusCode).toBe(200);
};

const ping = async (riderId: string, point: { lat: number; lng: number }) => {
  const response = await t.app.inject({
    method: 'POST',
    url: `/api/riders/${riderId}/location`,
    headers: t.bearer(riderId, 'rider'),
    payload: point,
  });
  expect(response.statusCode).toBe(200);
};

/** Waits for dispatch to offer the order to this rider, and accepts. */
const accept = async (orderId: string, riderId: string) => {
  for (const end = Date.now() + 5_000; ; await sleep(50)) {
    const listed = await t.app.inject({
      url: `/api/riders/${riderId}/offers`,
      headers: t.bearer(riderId, 'rider'),
    });
    const offer = listed.json().offers.find((o: { order_id: string }) => o.order_id === orderId);
    if (offer) {
      const response = await t.app.inject({
        method: 'POST',
        url: `/api/riders/${riderId}/offers/${offer.offer_id}/accept`,
        headers: t.bearer(riderId, 'rider'),
      });
      expect(response.statusCode).toBe(200);
      return;
    }
    if (Date.now() > end) throw new Error('never offered');
  }
};

describe('following an order from placed to delivered', () => {
  it('sends every change as its own message, with the rider and an ETA', async () => {
    const who = await w.place();
    const rider = await w.rider(1);
    const orderId = await place(who);
    const stream = await track(orderId, who.customer);

    expect(stream.response.status).toBe(200);
    expect(stream.response.headers.get('content-type')).toContain('text/event-stream');
    expect(stream.response.headers.get('cache-control')).toBe('no-cache, no-transform');
    expect(stream.response.headers.get('x-accel-buffering')).toBe('no');
    expect(await stream.next()).toMatchObject({
      type: 'snapshot',
      order_id: orderId,
      status: 'PLACED',
      payment_status: 'UNPAID',
      rider_id: null,
      rider_location: null,
      eta_basis: 'estimate',
      stale: true,
    });
    expect(stream.state.text).toMatch(/^retry: 3000\nid: 1\ndata: /);

    await pay(orderId);
    expect(await stream.next()).toMatchObject({ type: 'status', payment_status: 'PAID' });

    // Back to back, as fast as a test would: neither may swallow the other.
    await setStatus(orderId, 'restaurant', who.restaurant, 'ACCEPTED');
    await setStatus(orderId, 'restaurant', who.restaurant, 'READY');
    expect(await stream.next()).toMatchObject({ type: 'status', status: 'ACCEPTED' });
    expect(await stream.next()).toMatchObject({ type: 'status', status: 'READY' });

    await accept(orderId, rider);
    const assigned = await stream.next();
    expect(assigned).toMatchObject({ type: 'status', rider_id: rider, eta_basis: 'live', stale: false });
    expect(assigned.rider_location!.lat).toBeCloseTo(north(1).lat, 4);
    // 1 km back to the restaurant and 2 km on, at 20 km/h.
    expect(assigned.eta_seconds).toBeGreaterThan(520);
    expect(assigned.eta_seconds).toBeLessThan(560);

    await ping(rider, north(0.1));
    const moved = await stream.next();
    expect(moved).toMatchObject({ type: 'location' });
    expect(moved.eta_seconds).toBeLessThan(assigned.eta_seconds!);

    await setStatus(orderId, 'rider', rider, 'PICKED_UP');
    expect(await stream.next()).toMatchObject({ type: 'status', status: 'PICKED_UP' });
    await setStatus(orderId, 'rider', rider, 'DELIVERED');
    expect(await stream.next()).toMatchObject({
      type: 'status',
      status: 'DELIVERED',
      rider_location: null,
      eta_seconds: null,
    });
    await stream.ended();
    await ping(rider, north(3));
    expect(stream.messages.at(-1)!.status).toBe('DELIVERED');
  });

  it('moves both streams of a rider carrying two orders', async () => {
    const first = await w.place();
    const second = await w.place();
    const rider = await w.rider(1);
    const orders = [await w.readyOrder(first), await w.readyOrder(second)];
    await t.pool.query('UPDATE orders SET rider_id = $1, assigned_at = now() WHERE id = ANY($2::uuid[])', [rider, orders]);
    const a = await track(orders[0]!, first.customer);
    const b = await track(orders[1]!, second.customer);
    await a.next();
    await b.next();

    await ping(rider, north(0.5));
    expect(await a.next()).toMatchObject({ type: 'location' });
    expect(await b.next()).toMatchObject({ type: 'location' });
  });

  it('closes on a cancel', async () => {
    const who = await w.place();
    const orderId = await place(who);
    const stream = await track(orderId, who.customer);
    await stream.next();
    await setStatus(orderId, 'customer', who.customer, 'CANCELLED');
    expect(await stream.next()).toMatchObject({ status: 'CANCELLED', eta_seconds: null });
    await stream.ended();
  });

  it('keeps a change that commits while the first read is still running', async () => {
    const who = await w.place();
    const orderId = await place(who);
    const blocker = await t.pool.connect();
    let opening: Promise<Stream>;
    try {
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE restaurants IN ACCESS EXCLUSIVE MODE');
      opening = track(orderId, who.customer);
      await t.waitForBlocked(1);
      // As if this committed just after the read took its view of the order.
      await valkey.redis.publish(
        `order:${orderId}`,
        JSON.stringify({ version: 2, status: 'ACCEPTED', payment_status: 'PAID', rider_id: null, accepted_at: Date.now() }),
      );
      await blocker.query('COMMIT');
    } finally {
      blocker.release();
    }
    const stream = await opening;
    expect(await stream.next()).toMatchObject({ type: 'snapshot', version: 1 });
    expect(await stream.next()).toMatchObject({ type: 'status', version: 2, status: 'ACCEPTED' });
  });
});

describe('an order nobody will be offered any more', () => {
  it('has no arrival time once the search has stopped', async () => {
    const who = await w.place();
    const orderId = await w.readyOrder(who, 16 * 60);
    for (const end = Date.now() + 8_000; !(await w.events(orderId)).includes('dispatch_stopped'); await sleep(100)) {
      if (Date.now() > end) throw new Error('the search never stopped');
    }
    const stream = await track(orderId, who.customer);
    expect(await stream.next()).toMatchObject({ status: 'READY', eta_seconds: null, eta_basis: null, stale: true });
  });

  it('keeps its estimate while the search goes on', async () => {
    const who = await w.place();
    const stream = await track(await w.readyOrder(who, 60), who.customer);
    expect(await stream.next()).toMatchObject({ status: 'READY', eta_basis: 'estimate' });
  });
});

describe('who may follow an order', () => {
  it('is its customer or an admin, told before the stream starts', async () => {
    const who = await w.place();
    const other = await w.place();
    const orderId = await place(who);
    const url = `${base}/api/orders/${orderId}/track`;
    const status = async (headers: Record<string, string>, to = url) => (await subscribe(to, headers)).response.status;

    expect(await status({})).toBe(401);
    expect(await status(t.bearer(other.customer, 'customer'))).toBe(403);
    expect(await status(t.bearer(who.restaurant, 'restaurant'))).toBe(403);
    expect(await status(t.bearer(await w.rider(1), 'rider'))).toBe(403);
    expect(await status(t.bearer(who.customer, 'customer'), `${base}/api/orders/${randomUUID()}/track`)).toBe(404);
    expect(await status(t.bearer(who.customer, 'customer'), `${base}/api/orders/abc/track`)).toBe(404);
    expect(await status(t.bearer(randomUUID(), 'admin'))).toBe(200);
  });

  it('is described in the API docs', async () => {
    const docs = (await t.app.inject({ url: '/docs/json' })).json();
    expect(docs.paths['/api/orders/{id}/track'].get.description).toContain('text/event-stream');
  });

  it('may send the token in the URL, on this route only', async () => {
    const who = await w.place();
    const orderId = await place(who);
    const token = t.bearer(who.customer, 'customer').authorization.slice(7);
    expect((await subscribe(`${base}/api/orders/${orderId}/track?token=${token}`)).response.status).toBe(200);
    expect((await subscribe(`${base}/api/orders/${orderId}?token=${token}`)).response.status).toBe(401);
    const head = await fetch(`${base}/api/orders/${orderId}/track?token=${token}`, { method: 'HEAD' });
    expect(head.status).toBe(404);
  });

  it('never has its token logged, however the name is written', () => {
    for (const url of ['/api/orders/1/track?token=secret', '/api/orders/1/track?%74oken=secret', '/api/orders/1/track/?a=1&token=secret']) {
      expect(scrubUrl(url)).not.toContain('secret');
    }
  });
});

describe('reconnecting to a finished order', () => {
  it('is answered 204 only if the client already has the end of it', async () => {
    const who = await w.place();
    const orderId = await place(who);
    await setStatus(orderId, 'customer', who.customer, 'CANCELLED');

    const first = await track(orderId, who.customer);
    expect(await first.next()).toMatchObject({ type: 'snapshot', status: 'CANCELLED' });
    await first.ended();
    const behind = await track(orderId, who.customer, { 'last-event-id': '1' });
    expect(await behind.next()).toMatchObject({ status: 'CANCELLED' });
    await behind.ended();
    expect((await track(orderId, who.customer, { 'last-event-id': '2' })).response.status).toBe(204);
  });
});

describe('publishing', () => {
  const changes = async (orderId: string) => {
    const listener = valkey.redis.duplicate({ enableOfflineQueue: true, commandTimeout: undefined });
    const seen: { status: string }[] = [];
    listener.on('message', () => {
      // Read the moment the message arrives: a publish before the commit would still see the old row.
      void w.order(orderId).then((row) => seen.push(row as { status: string }));
    });
    await listener.subscribe(`order:${orderId}`);
    return { seen, stop: () => listener.disconnect() };
  };

  const atCommit = async (body: string, work: () => Promise<void>) => {
    await t.pool.query(`CREATE FUNCTION at_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${body} RETURN NULL; END $$`);
    await t.pool.query(
      'CREATE CONSTRAINT TRIGGER at_commit AFTER UPDATE ON orders DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION at_commit()',
    );
    try {
      await work();
    } finally {
      await t.pool.query('DROP FUNCTION at_commit CASCADE');
    }
  };

  const cancel = (orderId: string, customer: string) =>
    t.app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: t.bearer(customer, 'customer'),
      payload: { status: 'CANCELLED' },
    });

  it('happens only after the commit', async () => {
    const who = await w.place();
    const orderId = await place(who);
    const heard = await changes(orderId);
    await atCommit('PERFORM pg_sleep(0.5);', async () => {
      expect((await cancel(orderId, who.customer)).statusCode).toBe(200);
      await sleep(200);
    });
    heard.stop();
    expect(heard.seen.map((row) => row.status)).toEqual(['CANCELLED']);
  });

  it('does not happen when the commit fails', async () => {
    const who = await w.place();
    const orderId = await place(who);
    const heard = await changes(orderId);
    await atCommit(`RAISE EXCEPTION 'no';`, async () => {
      expect((await cancel(orderId, who.customer)).statusCode).toBe(500);
      await sleep(200);
    });
    heard.stop();
    expect(heard.seen).toEqual([]);
  });
});

describe('streams', () => {
  const channels = () => valkey.redis.call('PUBSUB', 'CHANNELS', 'order:*') as Promise<string[]>;

  it('stay open in number for one customer, and leave no subscription behind', async () => {
    const who = await w.place();
    const rider = await w.rider(1);
    const orders = [];
    for (let i = 0; i < 50; i++) orders.push(await w.readyOrder(who));
    await t.pool.query('UPDATE orders SET rider_id = $1 WHERE id = ANY($2::uuid[])', [rider, orders]);
    const open = await Promise.all(orders.map((id) => track(id, who.customer)));
    await Promise.all(open.map((stream) => stream.next()));
    expect(open.some((stream) => stream.state.ended)).toBe(false);

    open.forEach((stream) => stream.close());
    for (let tries = 0; (await channels()).length > 0 && tries < 100; tries++) await sleep(20);
    expect(await channels()).toEqual([]);
  });

  it('are limited to five per order, the oldest ended', async () => {
    const who = await w.place();
    const orderId = await place(who);
    const open = [];
    for (let i = 0; i < 6; i++) {
      open.push(await track(orderId, who.customer));
      await open[i]!.next();
    }
    await open[0]!.ended();
    expect(open.slice(1).some((stream) => stream.state.ended)).toBe(false);
  });
});

describe('when something fails', () => {
  /** A second server on the same data, with a short refresh and heartbeat. */
  const second = async (extra: object = {}) => {
    const app = await buildApp({
      logger: createLogger('silent'),
      checks: { db: async () => {}, redis: async () => {} },
      jwtSecret: 'x'.repeat(32),
      webhookSecret: WEBHOOK_SECRET,
      db: t.pool,
      redis: valkey.redis,
      trackMs: 100,
      heartbeatMs: 100,
      ...extra,
    });
    return { app, url: await listen(app) };
  };

  it('repairs a lost message at the next refresh, and keeps idle streams alive', async () => {
    const who = await w.place();
    const orderId = await place(who, NEAR);
    const { app, url } = await second();
    const stream = await subscribe(`${url}/api/orders/${orderId}/track`, t.bearer(who.customer, 'customer'));
    await stream.next();

    // Changed behind the server's back, so nothing is published.
    await t.pool.query(`UPDATE orders SET status = 'ACCEPTED', payment_status = 'PAID', version = 2 WHERE id = $1`, [orderId]);
    expect(await stream.next()).toMatchObject({ type: 'status', status: 'ACCEPTED', version: 2 });
    await sleep(300);
    expect(stream.state.text).toContain('\n\n: hb\n\n');
    await app.close();
  });

  it('ends open streams on shutdown without waiting for them', async () => {
    const who = await w.place();
    const orderId = await place(who);
    const { app, url } = await second({ shutdownGraceMs: 60_000 });
    const stream = await subscribe(`${url}/api/orders/${orderId}/track`, t.bearer(who.customer, 'customer'));
    await stream.next();
    const started = Date.now();
    await app.close();
    await stream.ended();
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('refuses a stream still opening when shutdown begins', async () => {
    const who = await w.place();
    const orderId = await place(who);
    // With Redis away, opening a stream waits a second for the subscription, long enough to shut down.
    const gone = createRedis('redis://127.0.0.1:1', createLogger('silent'));
    const { app, url } = await second({ redis: gone });
    const opening = subscribe(`${url}/api/orders/${orderId}/track`, t.bearer(who.customer, 'customer'));
    await sleep(100);
    const closing = app.close();
    expect((await opening).response.status).toBe(503);
    await closing;
    gone.disconnect();
  });

  it('still answers with the order when Redis cannot be reached', async () => {
    const who = await w.place();
    const orderId = await place(who);
    const gone = createRedis('redis://127.0.0.1:1', createLogger('silent'));
    const { app, url } = await second({ redis: gone });
    const stream = await subscribe(`${url}/api/orders/${orderId}/track`, t.bearer(who.customer, 'customer'));
    expect(await stream.next(5_000)).toMatchObject({ type: 'snapshot', status: 'PLACED', rider_location: null });
    stream.close();
    await app.close();
    gone.disconnect();
  });
});

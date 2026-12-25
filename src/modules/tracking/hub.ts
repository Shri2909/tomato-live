import type { ServerResponse } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import type { FastifyBaseLogger } from 'fastify';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import { AppError, isUnavailable } from '../../errors.ts';
import type { Identity } from '../../plugins/auth.ts';
import { positionsOf } from '../locations/store.ts';
import { estimate, type Position } from './eta.ts';
import { orderChannel, riderChannel, type OrderChange } from './publish.ts';
import * as repo from './repo.ts';
import type { Tracked } from './repo.ts';

/** Streams of one order by one caller. A sixth ends the oldest. */
const MAX_PER_ORDER = 5;
/** All streams of this server: it has 512 MB. */
const MAX_STREAMS = 1_000;
/** A client this far behind is not reading. */
const MAX_BUFFERED_BYTES = 64 * 1024;
/** The order unconfirmed for this long (the database is away): the rider may no longer be ours to show. */
const UNCONFIRMED_MS = 30_000;
const SUBSCRIBE_WAIT_MS = 1_000;

export interface HubSettings {
  /** How often every stream is checked against the database, in case a message was lost. */
  refreshMs: number;
  heartbeatMs: number;
}

const finished = (order: { status: string }) => order.status === 'DELIVERED' || order.status === 'CANCELLED';

interface Stream {
  orderId: string;
  userId: string;
  res: ServerResponse;
  closed: boolean;
  /** The first message has gone out. */
  started: boolean;
  /** A rider is being swapped in: pings are kept, not sent. */
  busy: boolean;
  order?: Tracked;
  /** The rider's other open orders, which may be delivered first. */
  others: Tracked[];
  riderId: string | null;
  position: Position | null;
  confirmedAt: number;
  /** The rider and ETA last sent, so a refresh sends only news. */
  sent: string;
  /** Changes are applied one at a time, so each gets its own message. */
  queue: Promise<unknown>;
}

export function createHub(db: pg.Pool, redis: Redis, settings: HubSettings, log: FastifyBaseLogger) {
  // A subscribed connection cannot run other commands, and this one waits out an outage.
  const subscriber = redis.duplicate({ enableOfflineQueue: true, maxRetriesPerRequest: null, commandTimeout: undefined });
  const channels = new Map<string, Set<Stream>>();
  const streams = new Set<Stream>();
  let closing = false;
  const warn = (err: unknown) => log.warn({ err }, 'tracking error');

  async function join(stream: Stream, channel: string) {
    let members = channels.get(channel);
    if (!members) channels.set(channel, (members = new Set()));
    members.add(stream);
    // Asked for by every stream, so none reads before the subscription is in place. With Redis away
    // the stream goes on from the database, and the subscription takes effect when Redis returns.
    await Promise.race([
      subscriber.subscribe(channel).catch(warn),
      sleep(SUBSCRIBE_WAIT_MS, undefined, { ref: false }),
    ]);
  }

  function leave(stream: Stream, channel: string) {
    const members = channels.get(channel);
    if (!members?.delete(stream) || members.size > 0) return;
    channels.delete(channel);
    subscriber.unsubscribe(channel).catch(warn);
  }

  function close(stream: Stream) {
    if (stream.closed) return;
    stream.closed = true;
    streams.delete(stream);
    leave(stream, orderChannel(stream.orderId));
    if (stream.riderId) leave(stream, riderChannel(stream.riderId));
  }

  function end(stream: Stream) {
    if (!stream.res.writableEnded) stream.res.end();
    close(stream);
  }

  function write(stream: Stream, chunk: string) {
    const { res } = stream;
    if (stream.closed || res.writableEnded || res.destroyed) return;
    if (res.writableLength > MAX_BUFFERED_BYTES) {
      res.destroy();
      close(stream);
      return;
    }
    res.write(chunk);
  }

  function view(stream: Stream) {
    const confirmed = Date.now() - stream.confirmedAt <= UNCONFIRMED_MS;
    return estimate(stream.order!, confirmed ? stream.position : null, stream.others, Date.now());
  }

  function send(stream: Stream, type: 'snapshot' | 'status' | 'location' | 'eta', prefix = '') {
    const order = stream.order!;
    const now = view(stream);
    stream.sent = JSON.stringify(now);
    const data = {
      type,
      order_id: order.id,
      status: order.status,
      payment_status: order.payment_status,
      rider_id: order.rider_id,
      ...now,
      version: order.version,
    };
    write(stream, `${prefix}id: ${order.version}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  /** Listens to the order's rider, if that changed, and then reads where they are. */
  async function follow(stream: Stream) {
    const next = stream.order!.rider_id;
    if (next === stream.riderId) return false;
    if (stream.riderId) leave(stream, riderChannel(stream.riderId));
    stream.riderId = next;
    stream.position = null;
    if (next && !stream.closed) {
      await join(stream, riderChannel(next));
      const known = (await positionsOf(redis, [next]).catch(() => undefined))?.get(next);
      if (known) moveTo(stream, known);
    }
    return true;
  }

  function moveTo(stream: Stream, position: Position) {
    if (stream.position && position.at < stream.position.at) return false;
    stream.position = position;
    return true;
  }

  function takeStops(stream: Stream, rows: Tracked[]) {
    stream.others = rows.filter((row) => row.id !== stream.orderId && row.rider_id === stream.riderId);
    const own = rows.find((row) => row.id === stream.orderId);
    // Only the database knows when the rider was assigned; a published change does not carry it.
    if (own && stream.order) stream.order.assigned_at = own.assigned_at;
  }

  async function apply(stream: Stream, change: OrderChange) {
    const order = stream.order;
    if (stream.closed || !order || change.version <= order.version) return;
    Object.assign(order, change, { accepted_at: change.accepted_at ?? order.accepted_at });
    stream.confirmedAt = Date.now();
    stream.busy = true;
    try {
      if ((await follow(stream)) && stream.riderId) {
        // Without it the ETA ignores the rider's other orders until the next refresh.
        await repo.openOrdersOf(db, [stream.riderId]).then((rows) => takeStops(stream, rows), warn);
      }
    } finally {
      stream.busy = false;
    }
    send(stream, 'status');
    if (finished(order)) end(stream);
  }

  async function reconcile(stream: Stream, row: Tracked | undefined, stops: Tracked[], position?: Position) {
    const order = stream.order;
    // An older version was read before a change that has since been published.
    if (stream.closed || !order || !row || row.version < order.version) return;
    const newer = row.version > order.version;
    stream.order = row;
    stream.confirmedAt = Date.now();
    stream.busy = true;
    try {
      await follow(stream);
    } finally {
      stream.busy = false;
    }
    takeStops(stream, [row, ...stops]);
    if (position) moveTo(stream, position);
    if (newer) send(stream, 'status');
    else if (JSON.stringify(view(stream)) !== stream.sent) send(stream, 'eta');
    if (finished(row)) end(stream);
  }

  const enqueue = (stream: Stream, work: () => Promise<void>) => {
    stream.queue = stream.queue.then(work).catch(warn);
  };

  /** Two queries and one Redis round trip, however many streams are open. */
  async function refresh() {
    const open = [...streams].filter((stream) => stream.started);
    if (open.length === 0) return;
    const orders = await repo.ordersById(db, [...new Set(open.map((stream) => stream.orderId))]);
    const byId = new Map(orders.map((row) => [row.id, row]));
    const riders = [...new Set(orders.flatMap((row) => (row.rider_id && !finished(row) ? [row.rider_id] : [])))];
    const stops = await repo.openOrdersOf(db, riders);
    const positions = await positionsOf(redis, riders).catch(() => new Map<string, Position>());
    for (const stream of open) {
      const row = byId.get(stream.orderId);
      enqueue(stream, () =>
        reconcile(
          stream,
          row && { ...row },
          stops.filter((stop) => stop.rider_id === row?.rider_id),
          positions.get(row?.rider_id ?? ''),
        ),
      );
    }
  }

  let refreshing: Promise<void> | undefined;
  const refreshNow = () => {
    refreshing ??= refresh()
      .catch(warn)
      .finally(() => {
        refreshing = undefined;
      });
  };
  const refreshTimer = setInterval(refreshNow, settings.refreshMs);
  const heartbeat = setInterval(() => {
    for (const stream of streams) if (stream.started) write(stream, ': hb\n\n');
  }, settings.heartbeatMs);

  subscriber.on('error', warn);
  // After an outage whatever was published meanwhile is gone.
  subscriber.on('ready', refreshNow);
  subscriber.on('message', (channel: string, message: string) => {
    const members = channels.get(channel);
    if (!members) return;
    const value = JSON.parse(message);
    for (const stream of members) {
      if (channel === orderChannel(stream.orderId)) {
        enqueue(stream, () => apply(stream, value as OrderChange));
      } else if (moveTo(stream, value as Position) && stream.started && !stream.busy) {
        send(stream, 'location');
      }
    }
  });

  async function read(orderId: string) {
    try {
      return await repo.orderWithStops(db, orderId);
    } catch (error) {
      if (!isUnavailable(error)) throw error;
      // A browser gives up for good on a 503, so a busy database gets one more try.
      await sleep(200);
      return repo.orderWithStops(db, orderId);
    }
  }

  /**
   * Starts a stream on a raw response. Throws, with nothing written, if the caller may not have one.
   * Returns "seen" if the order is over and the caller already has its end.
   */
  async function open(
    res: ServerResponse,
    caller: Identity,
    orderId: string,
    lastSeen: number | undefined,
    headers: Record<string, string>,
  ): Promise<'streaming' | 'seen'> {
    if (closing || streams.size >= MAX_STREAMS) throw new AppError(503, 'UNAVAILABLE', 'Too many streams, try again');
    let ready!: () => void;
    const stream: Stream = {
      orderId,
      userId: caller.sub,
      res,
      closed: false,
      started: false,
      busy: false,
      others: [],
      riderId: null,
      position: null,
      confirmedAt: 0,
      sent: '',
      // Changes published while the order is being read wait here until the first message is out.
      queue: new Promise<void>((resolve) => (ready = resolve)),
    };
    streams.add(stream);
    // Before the first await, so a caller who leaves early is not kept. The error listener stops a
    // broken connection from crashing the process.
    res.on('close', () => close(stream));
    res.on('error', () => close(stream));

    try {
      // Subscribe first, read second: nothing that commits in between is lost.
      await join(stream, orderChannel(orderId));
      const rows = await read(orderId);
      const order = rows.find((row) => row.id === orderId);
      if (!order) throw new AppError(404, 'NOT_FOUND', 'Order not found');
      if (caller.role !== 'admin' && order.customer_id !== caller.sub) {
        throw new AppError(403, 'FORBIDDEN', 'This order is not yours');
      }
      if (finished(order) && lastSeen !== undefined && lastSeen >= order.version) {
        close(stream);
        return 'seen';
      }
      stream.order = order;
      stream.confirmedAt = Date.now();
      await follow(stream);
      takeStops(stream, rows);
      // Shutdown ends only streams already started, so one still opening is refused.
      if (closing) throw new AppError(503, 'UNAVAILABLE', 'Shutting down, try again');

      const same = [...(channels.get(orderChannel(orderId)) ?? [])].filter(
        (other) => other !== stream && other.userId === caller.sub && other.started,
      );
      if (same.length >= MAX_PER_ORDER) end(same[0]!);

      // A caller who has already gone gets nothing; every write checks.
      if (!res.destroyed) {
        res.writeHead(200, {
          ...headers,
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          // Proxies must pass each message on at once.
          'x-accel-buffering': 'no',
        });
      }
      send(stream, 'snapshot', 'retry: 3000\n');
      stream.started = true;
      if (finished(order)) end(stream);
      ready();
      return 'streaming';
    } catch (error) {
      close(stream);
      throw error;
    }
  }

  /** Streams never finish by themselves, so shutdown ends them. Clients reconnect. */
  function stop() {
    closing = true;
    clearInterval(refreshTimer);
    clearInterval(heartbeat);
    for (const stream of [...streams]) if (stream.started) end(stream);
    subscriber.disconnect();
  }

  return { open, stop };
}

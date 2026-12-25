import type { Redis } from 'ioredis';
import { GenericContainer, Wait } from 'testcontainers';
import { createLogger } from '../../src/logger.ts';
import { savePing } from '../../src/modules/locations/store.ts';
import { createRedis, waitForRedis } from '../../src/redis.ts';
import { NEAR, type TestApp } from './app.ts';

export async function startValkey() {
  const container = await new GenericContainer('valkey/valkey:8-alpine')
    .withExposedPorts(6379)
    .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
    .start();
  const url = `redis://${container.getHost()}:${container.getMappedPort(6379)}`;
  const redis = createRedis(url, createLogger('silent'));
  await waitForRedis(redis, 3_000);
  return { redis, url, stop: async () => (redis.disconnect(), container.stop()) };
}

/** About this many kilometres north of the restaurant. */
export const north = (km: number) => ({ lat: NEAR.lat + km / 111.32, lng: NEAR.lng });

/** Orders, riders and restaurants set up directly, so each test starts from a known state. */
export function world(t: TestApp, redis: Redis) {
  const sql = async (text: string, values: unknown[] = []) => (await t.pool.query(text, values)).rows;

  const reset = async () => {
    // DELETE, not TRUNCATE: a worker may be reading these tables, and TRUNCATE can deadlock with it.
    for (const table of ['order_events', 'offers', 'idempotency_keys', 'payment_events', 'orders']) {
      await sql(`DELETE FROM ${table}`);
    }
    await sql('UPDATE riders SET load = 0');
    await redis.flushall();
  };

  const place = async () => {
    const who = await t.actors();
    await sql('UPDATE restaurants SET lat = $2, lng = $3 WHERE id = $1', [who.restaurant, NEAR.lat, NEAR.lng]);
    return who;
  };

  /** A rider this far from the restaurant who has just pinged. */
  const rider = async (km: number, capacity = 2) => {
    const id = (await t.actors()).rider;
    await sql('UPDATE riders SET capacity = $2, is_online = true WHERE id = $1', [id, capacity]);
    await savePing(redis, id, north(km));
    return id;
  };

  /** A paid order that has been waiting since this many seconds ago. */
  const readyOrder = async (who: { restaurant: string; customer: string }, secondsAgo = 0) =>
    (
      await sql(
        `INSERT INTO orders (customer_id, restaurant_id, total, items, delivery_lat, delivery_lng, status, payment_status, ready_at)
         VALUES ($1, $2, 100, '[]', 0, 0, 'READY', 'PAID', now() - $3 * interval '1 second') RETURNING id`,
        [who.customer, who.restaurant, secondsAgo],
      )
    )[0].id as string;

  const offers = (orderId: string) =>
    sql('SELECT id, rider_id, status FROM offers WHERE order_id = $1 ORDER BY created_at', [orderId]);
  const load = async (riderId: string) => (await sql('SELECT load FROM riders WHERE id = $1', [riderId]))[0].load as number;
  const order = async (orderId: string) => (await sql('SELECT status, rider_id FROM orders WHERE id = $1', [orderId]))[0];
  const events = async (orderId: string) =>
    (await sql('SELECT type FROM order_events WHERE order_id = $1 ORDER BY id', [orderId])).map((row) => row.type);

  return { sql, reset, place, rider, readyOrder, offers, load, order, events };
}

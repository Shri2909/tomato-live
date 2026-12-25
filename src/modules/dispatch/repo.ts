import type pg from 'pg';
import type { OrderRow } from '../orders/repo.ts';

type Db = pg.Pool | pg.PoolClient;

export const OFFER_SECONDS = 30;
/** How long before a rider whose offer lapsed may be offered the same order again. */
export const COOLDOWN_SECONDS = 30;

/** READY, no rider, no live offer, and not past the age limit. Oldest first. */
export async function waitingOrders(db: Db, maxAgeMinutes: number) {
  const { rows } = await db.query<{ id: string; restaurant_id: string; lat: number; lng: number }>(
    `SELECT o.id, o.restaurant_id, r.lat, r.lng FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.status = 'READY' AND o.rider_id IS NULL AND o.ready_at > now() - $1 * interval '1 minute'
       AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
     ORDER BY o.ready_at, o.id`,
    [maxAgeMinutes],
  );
  return rows;
}

/** How many more orders each of these riders can take. Full riders, and ids with no row, are left out. */
export async function freeSlots(db: Db, riderIds: string[]): Promise<Map<string, number>> {
  if (riderIds.length === 0) return new Map();
  const { rows } = await db.query<{ id: string; free: number }>(
    'SELECT id, capacity - load AS free FROM riders WHERE id = ANY($1::uuid[]) AND load < capacity',
    [riderIds],
  );
  return new Map(rows.map((row) => [row.id, row.free]));
}

/** Records the event for those orders that do not have one yet, and returns them. */
export async function insertOnce(db: Db, orderIds: string[], type: string): Promise<string[]> {
  if (orderIds.length === 0) return [];
  const { rows } = await db.query<{ order_id: string }>(
    `INSERT INTO order_events (order_id, type)
     SELECT waiting, $2 FROM unnest($1::uuid[]) AS waiting
     WHERE NOT EXISTS (SELECT 1 FROM order_events e WHERE e.order_id = waiting AND e.type = $2)
     RETURNING order_id`,
    [orderIds, type],
  );
  return rows.map((row) => row.order_id);
}

export async function ordersPastAge(db: Db, maxAgeMinutes: number): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM orders o WHERE status = 'READY' AND rider_id IS NULL AND ready_at <= now() - $1 * interval '1 minute'
       AND NOT EXISTS (SELECT 1 FROM order_events e WHERE e.order_id = o.id AND e.type = 'dispatch_stopped')`,
    [maxAgeMinutes],
  );
  return rows.map((row) => row.id);
}

/**
 * Offers a waiting order to one of these riders, in one statement (see migrations/002_offer_order.sql).
 * Returns the rider, or null if the order no longer waits, is locked, or none of them may take it.
 */
export async function offerToOne(db: Db, orderId: string, riderIds: string[]): Promise<string | null> {
  const { rows } = await db.query<{ rider: string | null }>('SELECT offer_order($1, $2::uuid[], $3, $4) AS rider', [
    orderId,
    riderIds,
    OFFER_SECONDS,
    COOLDOWN_SECONDS,
  ]);
  return rows[0]!.rider;
}

export async function pendingOffers(db: Db, riderId: string) {
  const { rows } = await db.query<{ offer_id: string; order_id: string }>(
    `SELECT id AS offer_id, order_id FROM offers
     WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > clock_timestamp() ORDER BY created_at, id`,
    [riderId],
  );
  return rows;
}

export async function hasPendingOffer(db: Db, orderId: string, riderId: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `SELECT 1 FROM offers WHERE order_id = $1 AND rider_id = $2 AND status = 'PENDING' AND expires_at > clock_timestamp()`,
    [orderId, riderId],
  );
  return rowCount! > 0;
}

export async function findOffer(db: Db, offerId: string) {
  const { rows } = await db.query<{ order_id: string; rider_id: string; status: string }>(
    'SELECT order_id, rider_id, status FROM offers WHERE id = $1',
    [offerId],
  );
  return rows[0];
}

/** Changes nothing unless the offer is still pending and, by the database clock now, not expired. */
export async function markAccepted(client: pg.PoolClient, offerId: string): Promise<boolean> {
  const { rowCount } = await client.query(
    `UPDATE offers SET status = 'ACCEPTED', responded_at = clock_timestamp()
     WHERE id = $1 AND status = 'PENDING' AND expires_at > clock_timestamp()`,
    [offerId],
  );
  return rowCount === 1;
}

/** Changes nothing, and returns nothing, unless the order is still READY with no rider. */
export async function assignRider(client: pg.PoolClient, orderId: string, riderId: string): Promise<OrderRow | undefined> {
  const { rows } = await client.query<OrderRow>(
    `UPDATE orders SET rider_id = $2, assigned_at = now(), updated_at = now(), version = version + 1
     WHERE id = $1 AND status = 'READY' AND rider_id IS NULL RETURNING *`,
    [orderId, riderId],
  );
  return rows[0];
}

export async function dueOffers(db: Db) {
  const { rows } = await db.query<{ id: string; order_id: string; rider_id: string }>(
    `SELECT id, order_id, rider_id FROM offers WHERE status = 'PENDING' AND expires_at <= clock_timestamp()
     ORDER BY expires_at LIMIT 500`,
  );
  return rows;
}

export async function lockRider(client: pg.PoolClient, riderId: string) {
  await client.query('SELECT 1 FROM riders WHERE id = $1 FOR NO KEY UPDATE', [riderId]);
}

/** False if it is no longer pending, so its slot is given back by one caller only. */
export async function markExpired(client: pg.PoolClient, offerId: string): Promise<boolean> {
  const { rowCount } = await client.query(
    `UPDATE offers SET status = 'EXPIRED', responded_at = clock_timestamp()
     WHERE id = $1 AND status = 'PENDING' AND expires_at <= clock_timestamp()`,
    [offerId],
  );
  return rowCount === 1;
}

export async function freeSlot(client: pg.PoolClient, riderId: string) {
  await client.query('UPDATE riders SET load = load - 1 WHERE id = $1', [riderId]);
}

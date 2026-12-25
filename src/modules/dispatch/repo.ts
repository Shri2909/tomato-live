import type pg from 'pg';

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

/** Of these, the riders with a free slot, in the order given. One with no row is left out. */
export async function withFreeSlot(db: Db, riderIds: string[]): Promise<string[]> {
  if (riderIds.length === 0) return [];
  const { rows } = await db.query<{ id: string }>('SELECT id FROM riders WHERE id = ANY($1::uuid[]) AND load < capacity', [
    riderIds,
  ]);
  const free = new Set(rows.map((row) => row.id));
  return riderIds.filter((id) => free.has(id));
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

/** Locks the order, or returns nothing at once if someone else holds it. */
export async function lockOrderIfFree(client: pg.PoolClient, orderId: string) {
  const { rows } = await client.query<{ status: string; rider_id: string | null }>(
    'SELECT status, rider_id FROM orders WHERE id = $1 FOR NO KEY UPDATE SKIP LOCKED',
    [orderId],
  );
  return rows[0];
}

/** Every rider this order has been offered to, and when their last offer ran out. */
export async function offerHistory(client: pg.PoolClient, orderId: string) {
  const { rows } = await client.query<{ rider_id: string; status: string; rested: boolean }>(
    `SELECT rider_id, max(status) FILTER (WHERE status = 'PENDING') AS status,
            max(expires_at) <= clock_timestamp() - $2 * interval '1 second' AS rested
     FROM offers WHERE order_id = $1 GROUP BY rider_id ORDER BY max(expires_at)`,
    [orderId, COOLDOWN_SECONDS],
  );
  return rows;
}

/** False if the rider is full, or has no row. The check and the increment are one statement. */
export async function takeSlot(client: pg.PoolClient, riderId: string): Promise<boolean> {
  const { rowCount } = await client.query('UPDATE riders SET load = load + 1 WHERE id = $1 AND load < capacity', [riderId]);
  return rowCount === 1;
}

export async function insertOffer(client: pg.PoolClient, orderId: string, riderId: string): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO offers (order_id, rider_id, expires_at)
     VALUES ($1, $2, clock_timestamp() + $3 * interval '1 second') RETURNING id`,
    [orderId, riderId, OFFER_SECONDS],
  );
  return rows[0]!.id;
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

/** Changes nothing unless the order is still READY with no rider. */
export async function assignRider(client: pg.PoolClient, orderId: string, riderId: string): Promise<boolean> {
  const { rowCount } = await client.query(
    `UPDATE orders SET rider_id = $2, assigned_at = now(), updated_at = now(), version = version + 1
     WHERE id = $1 AND status = 'READY' AND rider_id IS NULL`,
    [orderId, riderId],
  );
  return rowCount === 1;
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

import type pg from 'pg';
import type { NewOrder, OrderJson, Status } from './schema.ts';

type Db = pg.Pool | pg.PoolClient;

export interface OrderRow {
  id: string;
  status: Status;
  total: number;
  payment_status: 'UNPAID' | 'PAID';
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  items: NewOrder['items'];
  delivery_lat: number;
  delivery_lng: number;
  cancel_reason: string | null;
  version: number;
  accepted_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export const toOrderJson = (row: OrderRow): OrderJson => ({
  id: row.id,
  status: row.status,
  total: row.total,
  payment_status: row.payment_status,
  customer_id: row.customer_id,
  restaurant_id: row.restaurant_id,
  rider_id: row.rider_id,
  items: row.items,
  delivery_location: { lat: row.delivery_lat, lng: row.delivery_lng },
  cancel_reason: row.cancel_reason,
  created_at: row.created_at.toISOString(),
  updated_at: row.updated_at.toISOString(),
});

export async function findKey(db: Db, customerId: string, key: string) {
  const { rows } = await db.query<{ request_hash: string; response: OrderJson }>(
    'SELECT request_hash, response FROM idempotency_keys WHERE customer_id = $1 AND idem_key = $2',
    [customerId, key],
  );
  return rows[0];
}

/** False if another transaction is creating an order for this key right now. Released at commit or rollback. */
export async function tryKeyLock(client: pg.PoolClient, customerId: string, key: string): Promise<boolean> {
  const { rows } = await client.query<{ locked: boolean }>(
    'SELECT pg_try_advisory_xact_lock(hashtext($1), hashtext($2)) AS locked',
    [customerId, key],
  );
  return rows[0]!.locked;
}

export async function insertKey(client: pg.PoolClient, customerId: string, key: string, hash: string, order: OrderJson) {
  await client.query(
    `INSERT INTO idempotency_keys (customer_id, idem_key, request_hash, order_id, response)
     VALUES ($1, $2, $3, $4, $5)`,
    [customerId, key, hash, order.id, JSON.stringify(order)],
  );
}

export async function findRestaurant(db: Db, id: string) {
  const { rows } = await db.query<{ lat: number; lng: number }>('SELECT lat, lng FROM restaurants WHERE id = $1', [id]);
  return rows[0];
}

export async function insertOrder(
  client: pg.PoolClient,
  order: {
    customerId: string;
    restaurantId: string;
    total: number;
    items: NewOrder['items'];
    delivery: { lat: number; lng: number };
  },
): Promise<OrderRow> {
  const { rows } = await client.query<OrderRow>(
    `INSERT INTO orders (customer_id, restaurant_id, total, items, delivery_lat, delivery_lng)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    // pg would send a JavaScript array as a Postgres array, so the JSON column gets text.
    [order.customerId, order.restaurantId, order.total, JSON.stringify(order.items), order.delivery.lat, order.delivery.lng],
  );
  return rows[0]!;
}

export async function insertEvent(
  client: pg.PoolClient,
  event: { orderId: string; type: string; from: Status | null; to: Status | null; actorId: string | null; meta?: object },
) {
  await client.query(
    `INSERT INTO order_events (order_id, type, from_status, to_status, actor_id, meta)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [event.orderId, event.type, event.from, event.to, event.actorId, JSON.stringify(event.meta ?? {})],
  );
}

export async function findOrder(db: Db, id: string): Promise<OrderRow | undefined> {
  const { rows } = await db.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [id]);
  return rows[0];
}

/** Holds off every other change to this order until the transaction ends. Offer inserts are not blocked. */
export async function lockOrder(client: pg.PoolClient, id: string): Promise<OrderRow | undefined> {
  const { rows } = await client.query<OrderRow>('SELECT * FROM orders WHERE id = $1 FOR NO KEY UPDATE', [id]);
  return rows[0];
}

// Column names, never caller text: this is the one place a name is put into the SQL.
const STAMP: Record<Exclude<Status, 'PLACED'>, string> = {
  ACCEPTED: 'accepted_at',
  READY: 'ready_at',
  PICKED_UP: 'picked_up_at',
  DELIVERED: 'delivered_at',
  CANCELLED: 'cancelled_at',
};

/** Changes nothing, and returns nothing, unless the order is still in "from". */
export async function updateStatus(
  client: pg.PoolClient,
  id: string,
  from: Status,
  to: Exclude<Status, 'PLACED'>,
  cancelReason: string | null,
): Promise<OrderRow | undefined> {
  const { rows } = await client.query<OrderRow>(
    `UPDATE orders SET status = $3, cancel_reason = $4, ${STAMP[to]} = now(), updated_at = now(), version = version + 1
     WHERE id = $1 AND status = $2 RETURNING *`,
    [id, from, to, cancelReason],
  );
  return rows[0];
}

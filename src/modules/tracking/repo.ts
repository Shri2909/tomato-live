import type pg from 'pg';
import type { OrderRow } from '../orders/repo.ts';
import type { TrackedOrder } from './eta.ts';

export interface Tracked extends TrackedOrder {
  customer_id: string;
  payment_status: OrderRow['payment_status'];
  version: number;
}

type Row = Omit<Tracked, 'restaurant' | 'delivery' | 'accepted_at' | 'assigned_at'> & {
  restaurant_lat: number;
  restaurant_lng: number;
  delivery_lat: number;
  delivery_lng: number;
  accepted_at: Date | null;
  assigned_at: Date | null;
};

const SELECT = `SELECT o.id, o.customer_id, o.status, o.payment_status, o.rider_id, o.version, o.restaurant_id,
  o.delivery_lat, o.delivery_lng, o.accepted_at, o.assigned_at, r.lat AS restaurant_lat, r.lng AS restaurant_lng,
  EXISTS (SELECT 1 FROM order_events e WHERE e.order_id = o.id AND e.type = 'dispatch_stopped') AS dispatch_stopped
  FROM orders o JOIN restaurants r ON r.id = o.restaurant_id`;

async function select(db: pg.Pool, where: string, values: unknown[]): Promise<Tracked[]> {
  const { rows } = await db.query<Row>(`${SELECT} WHERE ${where}`, values);
  return rows.map(({ restaurant_lat, restaurant_lng, delivery_lat, delivery_lng, accepted_at, assigned_at, ...row }) => ({
    ...row,
    restaurant: { lat: restaurant_lat, lng: restaurant_lng },
    delivery: { lat: delivery_lat, lng: delivery_lng },
    accepted_at: accepted_at?.getTime() ?? null,
    assigned_at: assigned_at?.getTime() ?? null,
  }));
}

/** The order, and the other open orders of its rider, in one query. */
export const orderWithStops = (db: pg.Pool, orderId: string) =>
  select(
    db,
    `o.id = $1 OR (o.status IN ('READY', 'PICKED_UP') AND o.rider_id = (SELECT rider_id FROM orders WHERE id = $1))`,
    [orderId],
  );

export const ordersById = (db: pg.Pool, orderIds: string[]) => select(db, 'o.id = ANY($1::uuid[])', [orderIds]);

export const openOrdersOf = async (db: pg.Pool, riderIds: string[]) =>
  riderIds.length === 0
    ? []
    : select(db, `o.status IN ('READY', 'PICKED_UP') AND o.rider_id = ANY($1::uuid[])`, [riderIds]);

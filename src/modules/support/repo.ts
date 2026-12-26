import type pg from 'pg';
import type { Status } from '../orders/schema.ts';

export interface OrderFacts {
  id: string;
  status: Status;
  paid: boolean;
  rider_id: string | null;
  version: number;
  offer_expired: boolean;
  offer_pending: boolean;
  dispatch_stopped: boolean;
  created_at: Date;
  paid_at: Date | null;
  accepted_at: Date | null;
  ready_at: Date | null;
  assigned_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
  restaurant_lat: number;
  restaurant_lng: number;
  delivery_lat: number;
  delivery_lng: number;
}

// No item names and no cancel reason: text that someone typed is not read, so it cannot be repeated.
const SELECT = `SELECT o.id, o.status, o.payment_status = 'PAID' AS paid, o.rider_id, o.version,
  EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'EXPIRED') AS offer_expired,
  EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING' AND f.expires_at > now()) AS offer_pending,
  EXISTS (SELECT 1 FROM order_events e WHERE e.order_id = o.id AND e.type = 'dispatch_stopped') AS dispatch_stopped,
  o.created_at, o.paid_at, o.accepted_at, o.ready_at, o.assigned_at, o.picked_up_at, o.delivered_at, o.cancelled_at,
  r.lat AS restaurant_lat, r.lng AS restaurant_lng, o.delivery_lat, o.delivery_lng
  FROM orders o JOIN restaurants r ON r.id = o.restaurant_id`;

/** Open, and recent enough that someone may still be waiting for it. */
const OPEN = `o.status NOT IN ('DELIVERED', 'CANCELLED') AND o.created_at > now() - interval '24 hours'`;

/** Ownership is part of the query. A null customer is ops, who may read any order. */
export async function findFacts(db: pg.Pool, orderId: string, customerId: string | null): Promise<OrderFacts | undefined> {
  const { rows } = await db.query<OrderFacts>(
    `${SELECT} WHERE o.id = $1 AND ($2::uuid IS NULL OR o.customer_id = $2)`,
    [orderId, customerId],
  );
  return rows[0];
}

export const openFactsOf = async (db: pg.Pool, customerId: string, limit: number) =>
  (
    await db.query<OrderFacts>(
      `${SELECT} WHERE o.customer_id = $1 AND ${OPEN} ORDER BY o.created_at DESC LIMIT $2`,
      [customerId, limit],
    )
  ).rows;

export async function latestOrderId(db: pg.Pool, customerId: string): Promise<string | undefined> {
  const { rows } = await db.query<{ id: string }>(
    'SELECT id FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 1',
    [customerId],
  );
  return rows[0]?.id;
}

/** Paid orders first: abandoned unpaid ones must not push a late one off the list. */
export const allOpenFacts = async (db: pg.Pool) =>
  (await db.query<OrderFacts>(`${SELECT} WHERE ${OPEN} ORDER BY (o.payment_status = 'PAID') DESC, o.created_at LIMIT 500`)).rows;

import type { FastifyBaseLogger } from 'fastify';
import type { Redis } from 'ioredis';
import type { OrderRow } from '../orders/repo.ts';

/** A committed change to an order. */
export const orderChannel = (orderId: string) => `order:${orderId}`;
/** Where a rider is now. Every order that rider holds listens, so a ping needs no database read. */
export const riderChannel = (riderId: string) => `rider:${riderId}`;

/** What a subscriber needs to know, so it never has to read the order again to report it. */
export interface OrderChange {
  version: number;
  status: OrderRow['status'];
  payment_status: OrderRow['payment_status'];
  rider_id: string | null;
  accepted_at: number | null;
}

export type Publish = (order: OrderRow) => void;

/** Call only after the commit. Not waited for and never fails: a stream's refresh covers a lost message. */
export const publisher = (redis: Redis, log: FastifyBaseLogger): Publish => (order) => {
  const change: OrderChange = {
    version: order.version,
    status: order.status,
    payment_status: order.payment_status,
    rider_id: order.rider_id,
    accepted_at: order.accepted_at?.getTime() ?? null,
  };
  redis
    .publish(orderChannel(order.id), JSON.stringify(change))
    .catch((err: unknown) => log.warn({ err, orderId: order.id }, 'change not published'));
};

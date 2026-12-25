import { createHash } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import { withTransaction } from '../../db/pool.ts';
import { AppError } from '../../errors.ts';
import { parseId } from '../../ids.ts';
import type { Identity } from '../../plugins/auth.ts';
import { endOffers } from '../dispatch/release.ts';
import { hasPendingOffer } from '../dispatch/repo.ts';
import * as repo from './repo.ts';
import type { NewOrder, OrderJson, Status } from './schema.ts';
import { checkTransition } from './transitions.ts';

const uuid = z.uuid();

/**
 * Fingerprint of the body as the caller sent it, unknown fields included. Object keys are sorted, so
 * only key order and spacing may differ between a request and its retry.
 */
export function hashBody(body: unknown): string {
  const sortKeys = (_key: string, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
      : value;
  try {
    return createHash('sha256').update(JSON.stringify(body ?? null, sortKeys)).digest('hex');
  } catch (error) {
    if (error instanceof RangeError) throw new AppError(400, 'VALIDATION_ERROR', 'Body is nested too deeply');
    throw error;
  }
}

function replay(stored: { request_hash: string; response: OrderJson }, hash: string): OrderJson {
  if (stored.request_hash !== hash) {
    throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used with a different request');
  }
  return stored.response;
}

/** One order per customer and key, however often and however fast it is sent. */
export async function createOrder(
  pool: pg.Pool,
  customerId: string,
  key: string,
  input: NewOrder,
  hash: string,
): Promise<OrderJson> {
  const stored = await repo.findKey(pool, customerId, key);
  if (stored) return replay(stored, hash);

  return withTransaction(pool, async (client) => {
    if (!(await repo.tryKeyLock(client, customerId, key))) {
      throw new AppError(409, 'IDEMPOTENCY_KEY_IN_PROGRESS', 'A request with this Idempotency-Key is still running');
    }
    // The holder of the lock may have committed since the first look.
    const committed = await repo.findKey(client, customerId, key);
    if (committed) return replay(committed, hash);

    const restaurant = uuid.safeParse(input.restaurant_id).success
      ? await repo.findRestaurant(client, input.restaurant_id)
      : undefined;
    if (!restaurant) throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');

    const row = await repo.insertOrder(client, {
      customerId,
      restaurantId: input.restaurant_id,
      total: input.items.reduce((sum, line) => sum + line.price * line.qty, 0),
      items: input.items,
      delivery: input.delivery_location ?? restaurant,
    });
    await repo.insertEvent(client, {
      orderId: row.id,
      type: 'order_created',
      from: null,
      to: row.status,
      actorId: customerId,
    });
    const order = repo.toOrderJson(row);
    await repo.insertKey(client, customerId, key, hash, order);
    return order;
  });
}

/** The order, if it exists and the caller is one of the people on it. */
function ownOrder(order: repo.OrderRow | undefined, caller: Identity): repo.OrderRow {
  if (!order) throw new AppError(404, 'NOT_FOUND', 'Order not found');
  const owner = { customer: order.customer_id, restaurant: order.restaurant_id, rider: order.rider_id };
  if (caller.role !== 'admin' && owner[caller.role] !== caller.sub) {
    throw new AppError(403, 'FORBIDDEN', 'This order is not yours');
  }
  return order;
}

export async function readOrder(pool: pg.Pool, caller: Identity, orderId: string): Promise<OrderJson> {
  const order = await repo.findOrder(pool, parseId(orderId));
  // A rider with a live offer may read the order before deciding.
  if (order && caller.role === 'rider' && (await hasPendingOffer(pool, order.id, caller.sub))) {
    return repo.toOrderJson(order);
  }
  return repo.toOrderJson(ownOrder(order, caller));
}

/** The only code that changes an order's status. */
export async function changeStatus(
  pool: pg.Pool,
  caller: Identity,
  orderId: string,
  to: Status,
  reason?: string,
): Promise<OrderJson> {
  const id = parseId(orderId);
  return withTransaction(pool, async (client) => {
    const order = ownOrder(await repo.lockOrder(client, id), caller);
    const from = order.status;
    const illegal = () => new AppError(409, 'ILLEGAL_TRANSITION', `Order is ${from}; cannot change to ${to}`);

    const verdict = checkTransition(caller.role, from, to);
    if (verdict === 'forbidden') throw new AppError(403, 'FORBIDDEN', `Your role cannot set an order to ${to}`);
    if (verdict === 'illegal' || to === 'PLACED') throw illegal();
    if (to === 'ACCEPTED' && order.payment_status !== 'PAID') {
      throw new AppError(409, 'PAYMENT_REQUIRED', 'The order has not been paid');
    }

    const cancelReason = to === 'CANCELLED' ? (reason ?? null) : null;
    const updated = await repo.updateStatus(client, id, from, to, cancelReason);
    if (!updated) throw illegal();
    if (to === 'DELIVERED' || to === 'CANCELLED') await endOffers(client, id, to === 'DELIVERED' ? 'COMPLETED' : 'REVOKED');
    await repo.insertEvent(client, {
      orderId: id,
      type: 'status_changed',
      from,
      to,
      actorId: caller.sub,
      meta: cancelReason === null ? {} : { reason: cancelReason },
    });
    return repo.toOrderJson(updated);
  });
}

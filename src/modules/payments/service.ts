import type pg from 'pg';
import { withTransaction } from '../../db/pool.ts';
import { AppError } from '../../errors.ts';
import { parseId } from '../../ids.ts';
import { insertEvent, lockOrder, type OrderRow } from '../orders/repo.ts';
import * as repo from './repo.ts';

export interface Payment {
  eventId: string;
  orderId: string;
  amount: number;
}

export interface Outcome {
  /** This event id was already recorded for this order. */
  duplicate: boolean;
  /** This call is the one that marked the order paid. */
  paid: boolean;
  /** The order as this call left it, only when it did. */
  order?: OrderRow;
}

const reused = () => new AppError(409, 'EVENT_ID_REUSED', 'This event id was used for another order');

/**
 * Applies a verified payment.succeeded event, in one transaction. A refused event records nothing,
 * so a corrected one can be sent under the same id.
 */
export async function applyPayment(pool: pg.Pool, { eventId, orderId, amount }: Payment): Promise<Outcome> {
  const id = parseId(orderId);
  return withTransaction(pool, async (client) => {
    // The lock makes events for one order, and a cancel of it, take turns.
    const order = await lockOrder(client, id);
    if (!order) throw new AppError(404, 'NOT_FOUND', 'Order not found');
    if (amount !== order.total) throw new AppError(422, 'AMOUNT_MISMATCH', 'Amount differs from the order total');

    const recordedFor = await repo.findEventOrder(client, eventId);
    if (recordedFor === order.id) return { duplicate: true, paid: false };
    if (recordedFor !== undefined) throw reused();

    const unpaid = order.payment_status === 'UNPAID';
    if (unpaid && order.status === 'CANCELLED') {
      throw new AppError(409, 'ORDER_CANCELLED', 'The order is cancelled');
    }
    // Two orders hold different locks, so only the primary key settles who gets a shared id.
    if (!(await repo.insertPaymentEvent(client, eventId, order.id, order.total))) throw reused();
    // Already paid under another id: the id is kept, so its repeats are seen, and nothing else changes.
    if (!unpaid) return { duplicate: false, paid: false };

    const updated = await repo.markPaid(client, order.id);
    if (!updated) throw new Error('Locked unpaid order could not be marked paid');
    await insertEvent(client, {
      orderId: order.id,
      type: 'payment_succeeded',
      from: null,
      to: null,
      actorId: null,
      meta: { event_id: eventId, amount: order.total },
    });
    return { duplicate: false, paid: true, order: updated };
  });
}

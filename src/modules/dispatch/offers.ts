import type { Redis } from 'ioredis';
import type pg from 'pg';
import { withTransaction } from '../../db/pool.ts';
import { AppError } from '../../errors.ts';
import { nearbyRiders, stillSeen } from '../locations/store.ts';
import { insertEvent, lockOrder } from '../orders/repo.ts';
import * as repo from './repo.ts';

export interface PassOptions {
  radiusKm: number;
  maxAgeMinutes: number;
  /** One order failing must not stop the others, so failures are only reported. */
  onError?: (error: unknown, orderId: string) => void;
}

/**
 * Offers a waiting order to one of these riders, nearest first. False if the order no longer waits,
 * is locked by someone else, or none of them may take it.
 */
export async function offerOrder(pool: pg.Pool, orderId: string, riderIds: string[]): Promise<boolean> {
  return (await repo.offerToOne(pool, orderId, riderIds)) !== null;
}

/** One look at every waiting order, oldest first. */
export async function runPass(pool: pg.Pool, redis: Redis, options: PassOptions): Promise<void> {
  const waiting = await repo.waitingOrders(pool, options.maxAgeMinutes);
  // Read once per restaurant, not once per order. Free slots are counted down as offers are made;
  // if the count is out of date, the offer itself still checks the rider's capacity.
  const nearby = new Map<string, string[]>();
  const free = new Map<string, number>();
  const nobody: string[] = [];
  for (const order of waiting) {
    let riders = nearby.get(order.restaurant_id);
    if (!riders) {
      riders = await nearbyRiders(redis, order, options.radiusKm);
      nearby.set(order.restaurant_id, riders);
      const unknown = riders.filter((id) => !free.has(id));
      const slots = await repo.freeSlots(pool, unknown);
      for (const id of unknown) free.set(id, slots.get(id) ?? 0);
    }
    try {
      // Asked again for each offer: in a long pass, a rider may have gone silent since the list was read.
      const able = await stillSeen(redis, riders.filter((id) => free.get(id)! > 0));
      if (able.length === 0) {
        nobody.push(order.id);
        continue;
      }
      const rider = await repo.offerToOne(pool, order.id, able);
      if (rider) free.set(rider, free.get(rider)! - 1);
    } catch (error) {
      options.onError?.(error, order.id);
    }
  }
  await repo.insertOnce(pool, nobody, 'no_rider_available');
}

/** Orders that have just passed the age limit: recorded once, and left for a person to cancel. */
export async function stopStale(pool: pg.Pool, maxAgeMinutes: number): Promise<string[]> {
  return repo.insertOnce(pool, await repo.ordersPastAge(pool, maxAgeMinutes), 'dispatch_stopped');
}

export const listOffers = (pool: pg.Pool, riderId: string) => repo.pendingOffers(pool, riderId);

const notFound = () => new AppError(404, 'NOT_FOUND', 'Offer not found');
const expired = () => new AppError(409, 'OFFER_EXPIRED', 'This offer has expired');
const unavailable = () => new AppError(409, 'OFFER_NOT_AVAILABLE', 'This order is no longer available');

/**
 * A repeat by the same rider is answered like the first. A refusal changes nothing.
 * "changed" is the order, when this call is the one that assigned it.
 */
export async function acceptOffer(pool: pg.Pool, riderId: string, offerId: string) {
  const found = await repo.findOffer(pool, offerId);
  // Another rider's offer looks exactly like one that does not exist.
  if (!found || found.rider_id !== riderId) throw notFound();
  const accepted = { offer_id: offerId, order_id: found.order_id, status: 'ACCEPTED' as const };

  return withTransaction(pool, async (client) => {
    await lockOrder(client, found.order_id);
    // Read again: it may have expired, been revoked or been accepted while we waited.
    const { status } = (await repo.findOffer(client, offerId))!;
    if (status === 'ACCEPTED' || status === 'COMPLETED') return { accepted };
    if (status === 'EXPIRED') throw expired();
    if (status !== 'PENDING') throw unavailable();
    if (!(await repo.markAccepted(client, offerId))) throw expired();
    const changed = await repo.assignRider(client, found.order_id, riderId);
    if (!changed) throw unavailable();
    await insertEvent(client, {
      orderId: found.order_id,
      type: 'offer_accepted',
      from: null,
      to: null,
      actorId: riderId,
      meta: { offer_id: offerId, rider_id: riderId },
    });
    return { accepted, changed };
  });
}

/** Ends offers past their 30 s and frees their slots. Returns how many this call ended. */
export async function expireDue(pool: pg.Pool, onError?: (error: unknown, orderId: string) => void): Promise<number> {
  let ended = 0;
  for (const offer of await repo.dueOffers(pool)) {
    try {
      await withTransaction(pool, async (client) => {
        await lockOrder(client, offer.order_id);
        await repo.lockRider(client, offer.rider_id);
        if (!(await repo.markExpired(client, offer.id))) return;
        await repo.freeSlot(client, offer.rider_id);
        await insertEvent(client, {
          orderId: offer.order_id,
          type: 'offer_expired',
          from: null,
          to: null,
          actorId: null,
          meta: { offer_id: offer.id, rider_id: offer.rider_id },
        });
        ended++;
      });
    } catch (error) {
      onError?.(error, offer.order_id);
    }
  }
  return ended;
}

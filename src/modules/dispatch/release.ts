import type pg from 'pg';
import { insertEvent } from '../orders/repo.ts';

/**
 * Ends the offers of an order and gives back the rider slot each one held.
 * The caller must hold the order row lock. Lock order everywhere: order, rider, offer.
 */
export async function endOffers(client: pg.PoolClient, orderId: string, to: 'COMPLETED' | 'REVOKED'): Promise<void> {
  await client.query(
    `SELECT 1 FROM riders
     WHERE id IN (SELECT rider_id FROM offers WHERE order_id = $1 AND status IN ('PENDING', 'ACCEPTED'))
     ORDER BY id FOR NO KEY UPDATE`,
    [orderId],
  );
  // Only offers that change here give a slot back, so a slot is never freed twice.
  const { rows } = await client.query<{ id: string; rider_id: string }>(
    `UPDATE offers SET status = $2 WHERE order_id = $1 AND status IN ('PENDING', 'ACCEPTED') RETURNING id, rider_id`,
    [orderId, to],
  );
  for (const { id, rider_id } of rows) {
    await client.query('UPDATE riders SET load = load - 1 WHERE id = $1', [rider_id]);
    if (to === 'REVOKED') {
      await insertEvent(client, {
        orderId,
        type: 'offer_revoked',
        from: null,
        to: null,
        actorId: null,
        meta: { offer_id: id, rider_id },
      });
    }
  }
}

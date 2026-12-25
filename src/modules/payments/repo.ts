import type pg from 'pg';

/** The order an already recorded event belongs to. */
export async function findEventOrder(client: pg.PoolClient, eventId: string): Promise<string | undefined> {
  const { rows } = await client.query<{ order_id: string }>('SELECT order_id FROM payment_events WHERE event_id = $1', [
    eventId,
  ]);
  return rows[0]?.order_id;
}

/**
 * False if the id is already taken. If another transaction is inserting the same id, this waits for
 * it to commit or roll back first.
 */
export async function insertPaymentEvent(
  client: pg.PoolClient,
  eventId: string,
  orderId: string,
  amount: number,
): Promise<boolean> {
  const { rowCount } = await client.query(
    'INSERT INTO payment_events (event_id, order_id, amount) VALUES ($1, $2, $3) ON CONFLICT (event_id) DO NOTHING',
    [eventId, orderId, amount],
  );
  return rowCount === 1;
}

/** Changes nothing unless the order is still unpaid and not cancelled. */
export async function markPaid(client: pg.PoolClient, orderId: string): Promise<boolean> {
  const { rowCount } = await client.query(
    `UPDATE orders SET payment_status = 'PAID', paid_at = now(), updated_at = now(), version = version + 1
     WHERE id = $1 AND payment_status = 'UNPAID' AND status <> 'CANCELLED'`,
    [orderId],
  );
  return rowCount === 1;
}

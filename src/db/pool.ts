import pg from 'pg';
import type { Logger } from 'pino';

/** Every default here is "wait forever" in pg, so each one is set. */
export function createPool(connectionString: string, log: Logger): pg.Pool {
  const pool = new pg.Pool({
    connectionString,
    max: 10,
    connectionTimeoutMillis: 3_000,
    statement_timeout: 5_000,
    lock_timeout: 3_000,
    idle_in_transaction_session_timeout: 10_000,
  });
  // An unheard 'error' event would crash the process, for idle and checked-out clients alike.
  pool.on('error', (err) => log.error({ err }, 'idle database client failed'));
  pool.on('connect', (client) => client.on('error', (err) => log.error({ err }, 'database client failed')));
  return pool;
}

/** Runs `work` on a single connection inside BEGIN/COMMIT. */
export async function withTransaction<T>(pool: pg.Pool, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query('BEGIN');
    const result = await work(client);
    const commit = await client.query('COMMIT');
    // Postgres answers COMMIT with ROLLBACK if an earlier statement failed and was swallowed.
    if (commit.command !== 'COMMIT') throw new Error('Transaction was rolled back instead of committed');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {
      broken = true;
    });
    throw error;
  } finally {
    client.release(broken);
  }
}

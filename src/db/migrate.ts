import { readdir, readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Logger } from 'pino';
import { isUnavailable } from '../errors.ts';

// Resolves to <project>/migrations from both src/db and dist/db.
const DIRECTORY = fileURLToPath(new URL('../../migrations/', import.meta.url));
const LOCK_ID = 727_274;

/**
 * Applies new .sql files in name order, all in one transaction. Never edit an applied file.
 * Uses its own connection without timeouts, so a second instance can wait for the first.
 */
export async function migrate(connectionString: string): Promise<string[]> {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 5_000 });
  client.on('error', () => {}); // the failing query below reports it
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL lock_timeout = 0');
    await client.query('SET LOCAL statement_timeout = 0');
    await client.query('SELECT pg_advisory_xact_lock($1)', [LOCK_ID]);
    await client.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const done = await client.query<{ name: string }>('SELECT name FROM schema_migrations');
    const applied = new Set(done.rows.map((row) => row.name));
    const files = (await readdir(DIRECTORY)).filter((name) => name.endsWith('.sql') && !applied.has(name)).sort();
    for (const name of files) {
      await client.query(await readFile(DIRECTORY + name, 'utf8'));
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
    }
    await client.query('COMMIT');
    return files;
  } finally {
    await client.end(); // closing the connection rolls back anything uncommitted
  }
}

/** The database may still be starting; retry connection problems only. */
export async function migrateWithRetry(connectionString: string, log: Logger, attempts = 5): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      const files = await migrate(connectionString);
      log.info({ files }, 'database migrated');
      return;
    } catch (error) {
      if (attempt >= attempts || !isUnavailable(error)) throw error;
      log.warn({ err: error, attempt }, 'database not ready, retrying');
      await sleep(1_000 * 2 ** (attempt - 1));
    }
  }
}

import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect } from 'vitest';
import { buildApp, type AppDeps } from '../../src/app.ts';
import { migrate } from '../../src/db/migrate.ts';
import { createPool } from '../../src/db/pool.ts';
import { createLogger } from '../../src/logger.ts';
import { createActors } from '../../src/modules/eval/service.ts';
import type { Role } from '../../src/plugins/auth.ts';

export const NEAR = { lat: 12.9716, lng: 77.5946 };
export const WEBHOOK_SECRET = 'whsec_dummy_for_tests';

/** A real Postgres and the whole app, for tests that go through the routes. */
export async function startApp(logger = createLogger('silent'), extra: Partial<AppDeps> = {}) {
  const postgres = await new PostgreSqlContainer('postgres:18-alpine').start();
  await migrate(postgres.getConnectionUri());
  const pool = createPool(postgres.getConnectionUri(), createLogger('silent'));
  const app = await buildApp({
    logger,
    checks: { db: async () => {}, redis: async () => {} },
    jwtSecret: 'x'.repeat(32),
    webhookSecret: WEBHOOK_SECRET,
    db: pool,
    ...extra,
  });
  await app.ready();

  const bearer = (id: string, role: Role) => ({ authorization: `Bearer ${app.jwt.sign({ sub: id, role })}` });

  /** One fresh restaurant, customer and rider. */
  const actors = async () => {
    const ids = await createActors(pool, { riders: 1, restaurants: 1, customers: 1, near: NEAR, rider_capacity: 2 });
    return { rider: ids.riders[0]!, restaurant: ids.restaurants[0]!, customer: ids.customers[0]! };
  };

  const count = async (sql: string, values: unknown[] = []) =>
    (await pool.query(`SELECT count(*)::int AS n FROM ${sql}`, values)).rows[0].n as number;

  /** Waits until this many database sessions are stuck behind a lock. */
  const waitForBlocked = async (sessions: number) => {
    for (let tries = 0; tries < 100; tries++) {
      if ((await count(`pg_stat_activity WHERE wait_event_type = 'Lock'`)) >= sessions) return;
      await sleep(10);
    }
    throw new Error(`fewer than ${sessions} sessions are waiting for a lock`);
  };

  const stop = async () => {
    await app.close();
    await pool.end();
    await postgres.stop();
  };

  return { app, pool, bearer, actors, count, waitForBlocked, stop };
}

export type TestApp = Awaited<ReturnType<typeof startApp>>;

export function expectError(response: { statusCode: number; json: () => any }, status: number, code: string) {
  expect({ status: response.statusCode, code: response.json().error?.code }).toEqual({ status, code });
}

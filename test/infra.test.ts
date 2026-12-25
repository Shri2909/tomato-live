import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/db/migrate.ts';
import { createPool, withTransaction } from '../src/db/pool.ts';
import { describeError } from '../src/errors.ts';
import { createLogger } from '../src/logger.ts';
import { createRedis, waitForRedis } from '../src/redis.ts';

const log = createLogger('silent');
let postgres: StartedPostgreSqlContainer;
let valkey: StartedTestContainer;
let url: string;
let pool: pg.Pool;

beforeAll(async () => {
  [postgres, valkey] = await Promise.all([
    new PostgreSqlContainer('postgres:18-alpine').start(),
    new GenericContainer('valkey/valkey:8-alpine')
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start(),
  ]);
  url = postgres.getConnectionUri();
}, 300_000);

afterAll(async () => {
  await pool?.end();
  await postgres?.stop();
});

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error('expected a failure');
    },
    (error: unknown) => describeError(error),
  );

describe('migrations', () => {
  it('apply once when two instances start together, and are safe to rerun', async () => {
    const results = await Promise.all([migrate(url), migrate(url)]);
    expect(results.flat()).toEqual(['001_init.sql', '002_offer_order.sql']);
    expect(await migrate(url)).toEqual([]);
    pool = createPool(url, log);
    const tables = await pool.query("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'");
    expect(tables.rows[0].n).toBe(9);
  });
});

const addUser = (client: pg.PoolClient | pg.Pool, email: string, role = 'customer') =>
  client.query('INSERT INTO users (role, email) VALUES ($1, $2)', [role, email]);
const countUsers = async (email: string) =>
  (await pool.query('SELECT count(*)::int AS n FROM users WHERE email = $1', [email])).rows[0].n;

describe('database guards', () => {
  it('rolls the whole transaction back when work fails', async () => {
    await expect(
      withTransaction(pool, async (client) => {
        await addUser(client, 'rollback@test');
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await countUsers('rollback@test')).toBe(0);
  });

  it('says "unavailable" when the connection dies between two statements', async () => {
    const answer = await failure(
      withTransaction(pool, async (client) => {
        await addUser(client, 'dropped@test');
        const { rows } = await client.query('SELECT pg_backend_pid() AS pid');
        const gone = new Promise((done) => client.once('end', done));
        await pool.query('SELECT pg_terminate_backend($1)', [rows[0].pid]);
        await gone;
        await client.query('SELECT 1');
      }),
    );
    expect(answer).toMatchObject({ status: 503, code: 'UNAVAILABLE' });
    expect(await countUsers('dropped@test')).toBe(0);
  });

  it('refuses to report success if a failed statement was swallowed', async () => {
    await expect(
      withTransaction(pool, async (client) => {
        await addUser(client, 'swallow@test');
        await client.query('SELECT 1/0').catch(() => {});
      }),
    ).rejects.toThrow('rolled back');
    expect(await countUsers('swallow@test')).toBe(0);
  });

  it('turns constraint violations into 409', async () => {
    expect((await failure(addUser(pool, 'role@test', 'pirate'))).status).toBe(409);
    await addUser(pool, 'twice@test');
    expect((await failure(addUser(pool, 'twice@test'))).status).toBe(409);
  });

  it('gives up on a held lock and answers 503', async () => {
    await addUser(pool, 'lock@test');
    const lock = "SELECT 1 FROM users WHERE email = 'lock@test' FOR UPDATE";
    await withTransaction(pool, async (holder) => {
      await holder.query(lock);
      expect((await failure(withTransaction(pool, (waiter) => waiter.query(lock)))).status).toBe(503);
    });
  });

  it('fails fast with 503 when every connection is busy', async () => {
    const held = await Promise.all(Array.from({ length: 10 }, () => pool.connect()));
    const started = Date.now();
    expect((await failure(pool.query('SELECT 1'))).status).toBe(503);
    expect(Date.now() - started).toBeLessThan(5_000);
    held.forEach((client) => client.release());
  });
});

describe('redis', () => {
  it('works, then fails fast once the server is gone', async () => {
    const redis = createRedis(`redis://${valkey.getHost()}:${valkey.getMappedPort(6379)}`, log);
    await waitForRedis(redis, 3_000);
    expect(await redis.ping()).toBe('PONG');
    await valkey.stop();
    const started = Date.now();
    expect((await failure(redis.ping())).status).toBe(503);
    expect(Date.now() - started).toBeLessThan(3_000);
    redis.disconnect();
  });
});

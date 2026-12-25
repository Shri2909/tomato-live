import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { migrate } from '../src/db/migrate.ts';
import { createPool } from '../src/db/pool.ts';
import { createLogger } from '../src/logger.ts';
import { seedAccounts } from '../src/modules/auth/seed.ts';

it('/docs says what an order needs, and its example works as sent', async () => {
  const postgres = await new PostgreSqlContainer('postgres:18-alpine').start();
  await migrate(postgres.getConnectionUri());
  const pool = createPool(postgres.getConnectionUri(), createLogger('silent'));
  await seedAccounts(pool, 'a-test-admin-password');
  const app = await buildApp({
    logger: createLogger('silent'),
    checks: { db: async () => {}, redis: async () => {} },
    jwtSecret: 'x'.repeat(32),
    webhookSecret: 'whsec_dummy_for_tests',
    db: pool,
  });

  const { post } = (await app.inject('/docs/json')).json().paths['/api/orders'];
  const { schema, example } = post.requestBody.content['application/json'];
  expect(schema.required).toEqual(['restaurant_id']);
  expect(post.parameters.find((p: { name: string }) => p.name === 'Idempotency-Key').required).toBe(true);

  const customer = await pool.query(`SELECT id FROM users WHERE email = 'customer@tomato.test'`);
  const response = await app.inject({
    method: 'POST',
    url: '/api/orders',
    headers: {
      authorization: `Bearer ${app.jwt.sign({ sub: customer.rows[0].id, role: 'customer' })}`,
      'idempotency-key': randomUUID(),
    },
    payload: example ?? schema.example,
  });
  expect(response.statusCode).toBe(201);

  await app.close();
  await pool.end();
  await postgres.stop();
}, 300_000);

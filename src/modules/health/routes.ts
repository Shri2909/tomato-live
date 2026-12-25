import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorSchema } from '../../errors.ts';

export interface HealthChecks {
  db: () => Promise<unknown>;
  redis: () => Promise<unknown>;
}

const readySchema = z.object({ ok: z.boolean(), db: z.boolean(), redis: z.boolean() });

const passes = async (check: () => Promise<unknown>) => {
  try {
    await check();
    return true;
  } catch {
    return false;
  }
};

export const healthRoutes: FastifyPluginAsyncZod<{ checks: HealthChecks }> = async (app, { checks }) => {
  // No I/O on purpose: a database or Redis blip must not make the host restart the service.
  app.get(
    '/health',
    {
      config: { access: 'public' },
      schema: { summary: 'Process is up', response: { 200: z.object({ ok: z.boolean() }), 500: errorSchema } },
    },
    async () => ({ ok: true }),
  );

  app.get(
    '/health/ready',
    {
      config: { access: 'public' },
      schema: { summary: 'Database and Redis are reachable', response: { 200: readySchema, 503: readySchema } },
    },
    async (_request, reply) => {
      const [db, redis] = await Promise.all([passes(checks.db), passes(checks.redis)]);
      const ok = db && redis;
      return reply.code(ok ? 200 : 503).send({ ok, db, redis });
    },
  );
};

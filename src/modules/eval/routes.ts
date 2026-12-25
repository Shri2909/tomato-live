import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type pg from 'pg';
import { z } from 'zod';
import { errorSchema } from '../../errors.ts';
import type { Role } from '../../plugins/auth.ts';
import { createActors } from './service.ts';

// The upper bounds limit what one call can cost.
const count = (max: number) => z.number().int().min(0).max(max).default(0);

const actorsBody = z.object({
  riders: count(500).meta({ examples: [100] }),
  restaurants: count(100).meta({ examples: [10] }),
  customers: count(500).meta({ examples: [50] }),
  near: z.object({
    lat: z.number().min(-85.05112878).max(85.05112878).meta({ examples: [12.9716] }),
    lng: z.number().min(-180).max(180).meta({ examples: [77.5946] }),
  }),
  rider_capacity: z.number().int().min(1).max(20).default(2),
});

const actor = z.object({ id: z.string(), token: z.string() });
const actorsResponse = z.object({
  riders: z.array(actor.extend({ capacity: z.number() })),
  restaurants: z.array(actor),
  customers: z.array(actor),
});

/** A test hook the brief requires. Registered only when ENABLE_EVAL_HOOKS is true. */
export const evalRoutes: FastifyPluginAsyncZod<{ db: pg.Pool }> = async (app, { db }) => {
  app.post(
    '/api/eval/actors',
    {
      config: { access: 'public' },
      schema: {
        summary: 'Test hook: create riders, restaurants and customers with tokens',
        body: actorsBody,
        response: { 200: actorsResponse, 400: errorSchema, 503: errorSchema },
      },
    },
    async (request) => {
      const ids = await createActors(db, request.body);
      const signed = (role: Role) => (id: string) => ({ id, token: app.jwt.sign({ sub: id, role }) });
      request.log.info(
        { riders: ids.riders.length, restaurants: ids.restaurants.length, customers: ids.customers.length },
        'test actors created',
      );
      return {
        riders: ids.riders.map((id) => ({ ...signed('rider')(id), capacity: request.body.rider_capacity })),
        restaurants: ids.restaurants.map(signed('restaurant')),
        customers: ids.customers.map(signed('customer')),
      };
    },
  );
};

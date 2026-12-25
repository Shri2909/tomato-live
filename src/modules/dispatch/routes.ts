import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type pg from 'pg';
import { z } from 'zod';
import { AppError, errorSchema } from '../../errors.ts';
import { parseId } from '../../ids.ts';
import { listOffers } from './offers.ts';

const offerList = z.object({ offers: z.array(z.object({ offer_id: z.string(), order_id: z.string() })) });

export const dispatchRoutes: FastifyPluginAsyncZod<{ db: pg.Pool }> = async (app, { db }) => {
  app.get(
    '/api/riders/:id/offers',
    {
      config: { access: ['rider', 'admin'] },
      // Riders poll this: two log lines each time would bury everything else.
      logLevel: 'warn',
      schema: {
        summary: "A rider's pending offers",
        description: 'For that rider and admin. Errors: 403 FORBIDDEN; 404 NOT_FOUND.',
        params: z.object({ id: z.string() }),
        response: { 200: offerList, 404: errorSchema, 503: errorSchema },
      },
    },
    async (request) => {
      const riderId = parseId(request.params.id).toLowerCase();
      if (request.user.role === 'rider' && riderId !== request.user.sub) {
        throw new AppError(403, 'FORBIDDEN', 'These are not your offers');
      }
      return { offers: await listOffers(db, riderId) };
    },
  );
};

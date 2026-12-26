import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import { z } from 'zod';
import { AppError, errorSchema } from '../../errors.ts';
import { parseId } from '../../ids.ts';
import { latitude, longitude } from '../orders/schema.ts';
import { recordPing } from './service.ts';
import { createSweeper } from './sweep.ts';

/** The brief gives no body, so the same names as an order's delivery location are taken. */
const locationBody = z
  .object({
    lat: latitude.optional(),
    lng: longitude.optional(),
    latitude: latitude.optional(),
    longitude: longitude.optional(),
    lon: longitude.optional(),
  })
  .meta({
    // For /docs only: the other names are accepted too, so the check itself is in the transform.
    required: ['lat', 'lng'],
    description: 'latitude, longitude and lon are accepted as other names.',
    examples: [{ lat: 12.9716, lng: 77.5946 }],
  })
  .transform((body, ctx) => {
    const lat = body.lat ?? body.latitude;
    const lng = body.lng ?? body.longitude ?? body.lon;
    if (lat === undefined || lng === undefined) {
      ctx.addIssue({ code: 'custom', message: 'needs a numeric lat and lng within range' });
      return z.NEVER;
    }
    return { lat, lng };
  });

export const locationRoutes: FastifyPluginAsyncZod<{
  db: pg.Pool;
  redis: Redis;
  sweepMs?: number;
  onOnline?: () => void;
}> = async (
  app,
  { db, redis, sweepMs = 2_000, onOnline },
) => {
  const sweep = createSweeper(redis, db);
  let running: Promise<void> | undefined;
  const timer = setInterval(() => {
    // Never two at once: a slow sweep is skipped over, not queued behind.
    running ??= sweep()
      .catch((err: unknown) => app.log.warn({ err }, 'offline sweep failed'))
      .finally(() => {
        running = undefined;
      });
  }, sweepMs);
  app.addHook('preClose', async () => {
    clearInterval(timer);
    await running;
  });

  app.post(
    '/api/riders/:id/location',
    {
      config: { access: ['rider'], rateLimit: 'ping' },
      // Every rider calls this every 5 s: two log lines each would bury everything else.
      logLevel: 'warn',
      schema: {
        summary: "Send the rider's position",
        description:
          'Every 5 s. A rider silent for 60 s is offline. Errors: 400 VALIDATION_ERROR; 403 FORBIDDEN (another ' +
          'rider); 404 NOT_FOUND; 503 UNAVAILABLE.',
        params: z.object({ id: z.string() }),
        body: locationBody,
        response: { 200: z.object({ ok: z.boolean() }), 400: errorSchema, 404: errorSchema, 503: errorSchema },
      },
    },
    async (request) => {
      const riderId = parseId(request.params.id).toLowerCase();
      if (riderId !== request.user.sub) throw new AppError(403, 'FORBIDDEN', 'You can only send your own location');
      await recordPing(redis, db, riderId, request.body, onOnline);
      return { ok: true };
    },
  );
};

import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import { z } from 'zod';
import { errorSchema } from '../../errors.ts';
import { parseId } from '../../ids.ts';
import { createHub, type HubSettings } from './hub.ts';

export const trackingRoutes: FastifyPluginAsyncZod<{ db: pg.Pool; redis: Redis } & Partial<HubSettings>> = async (
  app,
  { db, redis, refreshMs = 10_000, heartbeatMs = 15_000 },
) => {
  const hub = createHub(db, redis, { refreshMs, heartbeatMs }, app.log);
  app.addHook('preClose', async () => hub.stop());

  app.get(
    '/api/orders/:id/track',
    {
      // A browser's EventSource cannot set headers, so this route alone takes ?token= too.
      config: { access: ['customer', 'admin'], queryToken: true },
      // A HEAD request would run the handler and hold a stream nobody reads.
      exposeHeadRoute: false,
      schema: {
        summary: 'Follow an order live (server-sent events)',
        description:
          'For its customer and admin. Send the token as usual, or as ?token= (for EventSource). The answer is ' +
          'text/event-stream of unnamed messages, each "id: <order version>" and "data: <JSON>" with type ' +
          '(snapshot first, then status, location or eta), order_id, status, payment_status, rider_id, ' +
          'rider_location {lat,lng} or null, eta_seconds or null, eta_basis (live, estimate or null), stale and ' +
          'version. A comment is sent every 15 s. The stream closes once the order is DELIVERED or CANCELLED; ' +
          'reconnecting with that Last-Event-ID answers 204. Errors, as JSON before the stream: 403 FORBIDDEN; ' +
          '404 NOT_FOUND; 503 UNAVAILABLE.',
        params: z.object({ id: z.string() }),
        querystring: z.object({ token: z.string().optional() }),
        response: { 204: z.null(), 404: errorSchema, 503: errorSchema },
      },
    },
    async (request, reply) => {
      const orderId = parseId(request.params.id).toLowerCase();
      const header = request.headers['last-event-id'];
      const lastSeen = typeof header === 'string' && /^\d+$/.test(header) ? Number(header) : undefined;
      // Written here rather than by a hook: taking over the response skips the hooks.
      const outcome = await hub.open(reply.raw, request.user, orderId, lastSeen, {
        'x-content-type-options': 'nosniff',
        'strict-transport-security': 'max-age=31536000',
      });
      if (outcome === 'seen') return reply.code(204).send(null);
      reply.hijack();
    },
  );
};

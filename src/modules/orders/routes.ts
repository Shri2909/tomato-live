import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type pg from 'pg';
import { z } from 'zod';
import { errorSchema } from '../../errors.ts';
import { findUsersByEmail } from '../auth/repo.ts';
import type { Publish } from '../tracking/publish.ts';
import { toOrderJson } from './repo.ts';
import { DEMO_ACCOUNTS } from '../auth/seed.ts';
import { orderBody, orderSchema, parseIdempotencyKey, statusBody } from './schema.ts';
import { changeStatus, createOrder, hashBody, readOrder } from './service.ts';

declare module 'fastify' {
  interface FastifyRequest {
    /** Taken before validation, which drops unknown fields. */
    bodyHash: string;
  }
}

const DEMO_RESTAURANT_EMAIL = DEMO_ACCOUNTS.find((account) => account.role === 'restaurant')!.email;

/** So the example in /docs works as sent. A placeholder if there is no demo restaurant. */
async function demoRestaurantId(db: pg.Pool): Promise<string> {
  try {
    const found = (await findUsersByEmail(db, [DEMO_RESTAURANT_EMAIL]))[0];
    return found?.id ?? '00000000-0000-0000-0000-000000000000';
  } catch {
    return '00000000-0000-0000-0000-000000000000';
  }
}

/** Changes after which a waiting order may get a rider: a new one waits, or a slot is free. */
const DISPATCH_AFTER = new Set(['READY', 'DELIVERED', 'CANCELLED']);

export const orderRoutes: FastifyPluginAsyncZod<{ db: pg.Pool; onFreed?: () => void; publish?: Publish }> = async (
  app,
  { db, onFreed, publish },
) => {
  app.decorateRequest('bodyHash', '');
  const exampleRestaurant = await demoRestaurantId(db);

  app.post(
    '/api/orders',
    {
      config: { access: ['customer'], rateLimit: 'order' },
      schema: {
        summary: 'Place an order',
        description:
          'Errors: 400 IDEMPOTENCY_KEY_REQUIRED or VALIDATION_ERROR; 404 RESTAURANT_NOT_FOUND; ' +
          '409 IDEMPOTENCY_KEY_IN_PROGRESS; 422 IDEMPOTENCY_KEY_REUSED. Repeating a key with the same ' +
          'body returns the first 201 answer.',
        // Optional here so that a missing key gets its own error code, from the handler.
        // "required" is for /docs only, like the one on the body.
        headers: z
          .object({ 'Idempotency-Key': z.string().optional().describe('Unique per order, 1 to 200 characters.') })
          .meta({ required: ['Idempotency-Key'] }),
        body: orderBody(exampleRestaurant),
        response: { 201: orderSchema, 400: errorSchema, 404: errorSchema, 409: errorSchema, 422: errorSchema, 503: errorSchema },
      },
      preValidation: async (request) => {
        request.bodyHash = hashBody(request.body);
      },
    },
    async (request, reply) => {
      const key = parseIdempotencyKey((request.headers as Record<string, string | undefined>)['idempotency-key']);
      const order = await createOrder(db, request.user.sub, key, request.body, request.bodyHash);
      request.log.info({ orderId: order.id }, 'order placed');
      return reply.code(201).send(order);
    },
  );

  const params = z.object({ id: z.string() });
  const everyRole = ['customer', 'restaurant', 'rider', 'admin'] as const;

  app.get(
    '/api/orders/:id',
    {
      config: { access: everyRole },
      schema: {
        summary: 'Read an order',
        description:
          'For its customer, restaurant, assigned or offered rider, and for admin. Errors: 403 FORBIDDEN; 404 NOT_FOUND.',
        params,
        response: { 200: orderSchema, 404: errorSchema, 503: errorSchema },
      },
    },
    async (request) => readOrder(db, request.user, request.params.id),
  );

  app.post(
    '/api/orders/:id/status',
    {
      config: { access: everyRole },
      schema: {
        summary: 'Move an order to its next status, or cancel it',
        description:
          'PLACED > ACCEPTED (restaurant, order paid) > READY (restaurant) > PICKED_UP > DELIVERED (assigned rider). ' +
          'CANCELLED: customer while PLACED; restaurant up to READY; admin up to PICKED_UP. ' +
          'Errors: 403 FORBIDDEN; 404 NOT_FOUND; 409 ILLEGAL_TRANSITION (also the same status twice) or PAYMENT_REQUIRED.',
        params,
        body: statusBody,
        response: { 200: orderSchema, 400: errorSchema, 404: errorSchema, 409: errorSchema, 503: errorSchema },
      },
    },
    async (request) => {
      const { status, reason } = request.body;
      const order = await changeStatus(db, request.user, request.params.id, status, reason);
      publish?.(order);
      request.log.info({ orderId: order.id, status }, 'order status changed');
      // After the commit, and not waited for: matching never happens inside the request.
      if (DISPATCH_AFTER.has(status)) onFreed?.();
      return toOrderJson(order);
    },
  );
};

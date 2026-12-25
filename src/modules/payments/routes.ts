import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type pg from 'pg';
import { z } from 'zod';
import { AppError, errorSchema } from '../../errors.ts';
import type { Publish } from '../tracking/publish.ts';
import { eventEnvelope, PAYMENT_SUCCEEDED, paymentData, paymentEvent, received } from './schema.ts';
import { applyPayment } from './service.ts';
import { checkSignature } from './signature.ts';

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const message = result.error.issues.map((issue) => `body/${issue.path.join('/')} ${issue.message}`).join('; ');
  throw new AppError(400, 'VALIDATION_ERROR', message);
}

function parseJson(raw: Buffer): unknown {
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw new AppError(400, 'VALIDATION_ERROR', 'Body is not valid JSON');
  }
}

export const paymentRoutes: FastifyPluginAsyncZod<{ db: pg.Pool; secret: string; publish?: Publish }> = async (
  app,
  { db, secret, publish },
) => {
  // The signature covers the exact bytes sent, so in this plugin alone nothing parses the body.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));

  app.post(
    '/api/payments/webhook',
    {
      config: { access: 'public' },
      // The schemas below only describe the route in /docs. Checking them here would answer an
      // unsigned request with 400 before its signature was looked at.
      validatorCompiler: () => (data) => ({ value: data }),
      schema: {
        summary: 'Payment provider events',
        description:
          'Send X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>, at most 300 s old. ' +
          'A repeated event answers 200 with duplicate true. Errors: 400 VALIDATION_ERROR; 401 INVALID_SIGNATURE; ' +
          '404 NOT_FOUND; 409 ORDER_CANCELLED or EVENT_ID_REUSED; 422 AMOUNT_MISMATCH.',
        headers: z.object({ 'X-Signature': z.string().optional() }).meta({ required: ['X-Signature'] }),
        body: paymentEvent,
        response: {
          200: received,
          400: errorSchema,
          401: errorSchema,
          404: errorSchema,
          409: errorSchema,
          422: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request) => {
      // Undefined when there is no body at all.
      const raw = (request.body as unknown as Buffer | undefined) ?? Buffer.alloc(0);
      const header = (request.headers as Record<string, string | string[] | undefined>)['x-signature'];
      const refusal = checkSignature(secret, header, raw, Math.floor(Date.now() / 1000));
      if (refusal) {
        request.log.warn({ reason: refusal }, 'webhook signature refused');
        throw new AppError(401, 'INVALID_SIGNATURE', 'Invalid signature');
      }

      const body = parseJson(raw);
      const { id: eventId, type } = parse(eventEnvelope, body);
      if (type !== PAYMENT_SUCCEEDED) {
        request.log.info({ eventId, type }, 'webhook event ignored');
        return { received: true as const };
      }
      const data = parse(z.object({ data: paymentData }), body).data;
      const details = { eventId, orderId: data.order_id, amount: data.amount };

      try {
        const { order, ...outcome } = await applyPayment(db, details);
        if (order) publish?.(order);
        request.log.info({ ...details, ...outcome }, 'payment received');
        return { received: true as const, ...(outcome.duplicate ? { duplicate: true as const } : {}) };
      } catch (error) {
        // Nothing is stored for a refused payment, so this line is the only trace of it.
        if (error instanceof AppError) request.log.warn({ ...details, code: error.code }, 'payment refused');
        throw error;
      }
    },
  );
};

import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import { z } from 'zod';
import { AppError, errorSchema } from '../../errors.ts';
import { STATUSES } from '../orders/schema.ts';
import { DELAY_REASONS } from './delay.ts';
import { createModel, type LlmSettings } from './llm.ts';
import { answer, delays } from './service.ts';

/** Per user in any minute: past the first number no model, past the second no answer. */
const WITH_MODEL = 5;
const AT_ALL = 30;

/** Counts one user's questions over the last minute. In memory: a restart forgets, which is harmless. */
function createCounter() {
  const seen = new Map<string, number[]>();
  return (userId: string): number => {
    const now = Date.now();
    const recent = (seen.get(userId) ?? []).filter((at) => now - at < 60_000);
    if (recent.length >= AT_ALL) {
      const wait = Math.ceil((recent[0]! + 60_000 - now) / 1000);
      throw new AppError(429, 'RATE_LIMITED', 'Too many questions, wait a little', { 'retry-after': String(wait) });
    }
    recent.push(now);
    seen.delete(userId);
    seen.set(userId, recent);
    // The user asked longest ago is first.
    if (seen.size > 10_000) seen.delete(seen.keys().next().value!);
    return recent.length;
  };
}

const question = z.string().trim().min(1).max(500);
// Any short text: a malformed id gets the same 404 as an unknown one. Null is the same as left out.
const orderId = z.string().max(64).nullish();

const askBody = z
  .object({
    question: question.optional(),
    // Other names for the question. Checked only if "question" is left out.
    message: z.unknown().optional(),
    query: z.unknown().optional(),
    order_id: orderId,
    // The same field as some clients spell it. Ignoring it would answer about a different order.
    orderId,
  })
  .meta({
    // For /docs only: the other names are accepted too, so the check itself is in the transform.
    required: ['question'],
    description: 'message and query are accepted as other names for question.',
  })
  .transform((body, ctx) => {
    const asked = question.safeParse(body.question ?? body.message ?? body.query);
    if (!asked.success) {
      ctx.addIssue({ code: 'custom', path: ['question'], message: 'needs 1 to 500 characters of text' });
      return z.NEVER;
    }
    return { question: asked.data, order_id: body.order_id ?? body.orderId ?? undefined };
  });

const askResponse = z.object({
  answer: z.string(),
  order_id: z.string().nullable(),
  status: z.enum(STATUSES).nullable(),
  delay_reason: z.enum(DELAY_REASONS).nullable(),
  eta_seconds: z.number().int().nullable(),
  tool_calls: z.array(z.string()),
  source: z.enum(['llm', 'template']),
  as_of: z.string(),
});

const delaysResponse = z.object({
  orders: z.array(
    z.object({
      order_id: z.string(),
      status: z.enum(STATUSES),
      delay_reason: z.enum(DELAY_REASONS).nullable(),
      waiting_seconds: z.number().int(),
      rider_silent: z.boolean(),
    }),
  ),
});

export const supportRoutes: FastifyPluginAsyncZod<{ db: pg.Pool; redis?: Redis; llm?: LlmSettings }> = async (
  app,
  { db, redis, llm },
) => {
  if (!llm?.apiKey) app.log.warn('no LLM_API_KEY: support answers from templates only');
  const choose = createModel(llm, app.log);
  const count = createCounter();

  app.post(
    '/api/support/ask',
    {
      config: { access: ['customer', 'admin'] },
      schema: {
        summary: 'Ask about an order',
        description:
          'A model picks which lookup fits the question; the server writes every sentence from the database. ' +
          '"source" is "template" when the model was not used. Without "order_id" the caller\'s open order is used.',
        body: askBody,
        response: { 200: askResponse, 400: errorSchema, 404: errorSchema, 429: errorSchema },
      },
    },
    async (request) => {
      const asked = count(request.user.sub);
      const { question, order_id } = request.body;
      const model = asked > WITH_MODEL ? async () => null : choose;
      return answer({ db, redis }, model, request.user, question, order_id);
    },
  );

  app.get(
    '/api/admin/delays',
    {
      config: { access: ['admin'] },
      schema: {
        summary: 'Open orders that are late',
        description:
          'Orders of the last 24 hours that are late or whose rider has sent no position for a minute, oldest first, at most 100, paid orders first. The reasons come from fixed rules.',
        response: { 200: delaysResponse },
      },
    },
    async () => ({ orders: await delays({ db, redis }) }),
  );
};

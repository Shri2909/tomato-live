import { z } from 'zod';

export const PAYMENT_SUCCEEDED = 'payment.succeeded';

/** What every event has. Anything else in it is ignored. */
export const eventEnvelope = z.object({
  // Stored as text, so it must be something the database can hold.
  id: z
    .string()
    .min(1)
    .max(200)
    .refine((value) => value.isWellFormed() && !value.includes('\0'), 'has a character that cannot be stored'),
  type: z.string().max(100),
});

/** Checked only for payment.succeeded: other types may carry other data. */
export const paymentData = z.object({
  order_id: z.string().max(100),
  // Any number: one that is not the order's total is a mismatch, not a bad request.
  amount: z.number(),
});

/** The whole body, for /docs. */
export const paymentEvent = eventEnvelope.extend({ data: paymentData }).meta({
  examples: [
    {
      id: 'evt_1',
      type: PAYMENT_SUCCEEDED,
      data: { order_id: '00000000-0000-0000-0000-000000000000', amount: 400 },
    },
  ],
});

export const received = z.object({ received: z.literal(true), duplicate: z.literal(true).optional() });

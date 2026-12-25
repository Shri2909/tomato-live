import { z } from 'zod';
import { AppError } from '../../errors.ts';

export const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type Status = (typeof STATUSES)[number];

/** The brief gives no order body, so everything but the restaurant is optional. These fill the gaps. */
const DEFAULT_ITEM = { name: 'Item', price: 100, qty: 1 };

export const latitude = z.number().min(-85.05112878).max(85.05112878);
export const longitude = z.number().min(-180).max(180);

// Generous, since the brief gives none. 100 x 10,000,000 x 1,000 = 1e12 is exact in JavaScript
// (below 2^53) but too big for the INTEGER total column, so the total is checked as well.
const MAX_ITEMS = 100;
const MAX_PRICE = 10_000_000;
const MAX_QTY = 1_000;
const MAX_TOTAL = 2_147_483_647;

/** A lone surrogate, such as half an emoji, is not real text and the database refuses it as JSON. */
const wellFormed = (value: string) => value.isWellFormed();
const BROKEN_TEXT = 'has a broken character, such as half an emoji';

const item = z.object({
  name: z.string().min(1).max(100).refine(wellFormed, BROKEN_TEXT).optional(),
  price: z.number().int().min(1).max(MAX_PRICE).optional(),
  qty: z.number().int().min(1).max(MAX_QTY).optional(),
  quantity: z.number().int().min(1).max(MAX_QTY).optional(),
});

const location = z.object({
  lat: latitude.optional(),
  lng: longitude.optional(),
  latitude: latitude.optional(),
  longitude: longitude.optional(),
  lon: longitude.optional(),
});

/** Unknown fields, "total" among them, are dropped. */
export const orderBody = (exampleRestaurant: string) =>
  z
    .object({
      restaurant_id: z.string().max(100).optional(),
      restaurantId: z.string().max(100).optional(),
      items: z.array(item).min(1).max(MAX_ITEMS).optional(),
      delivery_location: location.optional(),
      // Other names for delivery_location. Checked only if one of them is the position used.
      dropoff: z.unknown().optional(),
      location: z.unknown().optional(),
    })
    .meta({
      // For /docs only: restaurantId is also accepted, so the check itself is in the transform.
      required: ['restaurant_id'],
      description:
        'Only restaurant_id is required. items defaults to [{"name":"Item","price":100,"qty":1}], and so does ' +
        'each value left out of an item. delivery_location (also dropoff or location) defaults to the ' +
        'restaurant. total = sum of price x qty, at most 2147483647.',
      examples: [
        {
          restaurant_id: exampleRestaurant,
          items: [{ name: 'Pizza', price: 200, qty: 2 }],
          delivery_location: { lat: 12.9716, lng: 77.5946 },
        },
      ],
    })
    .transform((body, ctx) => {
      const fail = (path: string, message: string) => {
        ctx.addIssue({ code: 'custom', path: [path], message });
        return z.NEVER;
      };
      const restaurant = body.restaurant_id ?? body.restaurantId;
      if (restaurant === undefined) return fail('restaurant_id', 'is required');

      // The first of the three that is not an empty object. The main name wins.
      const sent = (['delivery_location', 'dropoff', 'location'] as const).filter((name) => body[name] !== undefined);
      const name = sent.find((candidate) => JSON.stringify(body[candidate]) !== '{}') ?? sent[0];
      let delivery: { lat: number; lng: number } | null = null;
      if (name) {
        const position = location.safeParse(body[name]);
        const lat = position.data?.lat ?? position.data?.latitude;
        const lng = position.data?.lng ?? position.data?.longitude ?? position.data?.lon;
        if (lat === undefined || lng === undefined) return fail(name, 'needs a numeric lat and lng within range');
        delivery = { lat, lng };
      }

      const lines: z.infer<typeof item>[] = body.items ?? [{}];
      const items = lines.map((line) => ({
        name: line.name ?? DEFAULT_ITEM.name,
        price: line.price ?? DEFAULT_ITEM.price,
        qty: line.qty ?? line.quantity ?? DEFAULT_ITEM.qty,
      }));
      if (items.reduce((sum, line) => sum + line.price * line.qty, 0) > MAX_TOTAL) {
        return fail('items', `add up to a total above ${MAX_TOTAL}`);
      }
      return { restaurant_id: restaurant.toLowerCase(), items, delivery_location: delivery };
    });

export type NewOrder = z.infer<ReturnType<typeof orderBody>>;

/** Accepts the key bare or in quotes, as the IETF draft writes it. */
export function parseIdempotencyKey(header: string | string[] | undefined): string {
  const key = String(header ?? '')
    .trim()
    .replace(/^"(.*)"$/, '$1');
  if (key.trim() === '') {
    throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header with this request');
  }
  if (key.length > 200) throw new AppError(400, 'VALIDATION_ERROR', 'Idempotency-Key is longer than 200 characters');
  return key;
}

export const statusBody = z.object({
  status: z
    .string()
    .max(20)
    .meta({ description: 'ACCEPTED, READY, PICKED_UP, DELIVERED or CANCELLED', examples: ['CANCELLED'] })
    .transform((value) => value.toUpperCase().replace(/^CANCELED$/, 'CANCELLED'))
    .pipe(z.enum(STATUSES)),
  reason: z
    .string()
    .max(200)
    .refine(wellFormed, BROKEN_TEXT)
    .optional()
    .meta({ description: 'Kept only when cancelling', examples: ['ordered twice'] }),
});

export const orderSchema = z.object({
  id: z.string(),
  status: z.enum(STATUSES),
  total: z.number(),
  payment_status: z.enum(['UNPAID', 'PAID']),
  customer_id: z.string(),
  restaurant_id: z.string(),
  rider_id: z.string().nullable(),
  items: z.array(z.object({ name: z.string(), price: z.number(), qty: z.number() })),
  delivery_location: z.object({ lat: z.number(), lng: z.number() }),
  cancel_reason: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});

export type OrderJson = z.infer<typeof orderSchema>;

/** Why an order is late, by rules over the times written with each order event. No model is involved. */
export const DELAY_REASONS = [
  'PAYMENT_PENDING',
  'RESTAURANT_SLOW',
  'OFFERS_TIMED_OUT',
  'NO_RIDER_AVAILABLE',
  'RIDER_EN_ROUTE_DELAY',
  'ON_TIME',
] as const;
export type DelayReason = (typeof DELAY_REASONS)[number];

/** Seconds allowed at each stage before an order counts as late. Our own rules of thumb. */
const PAYMENT_GRACE = 120;
const KITCHEN_LIMIT = 600;
const RIDER_SEARCH_LIMIT = 60;
const TRAVEL_GRACE = 300;

export interface DelayInput {
  status: string;
  paid: boolean;
  hasRider: boolean;
  offerExpired: boolean;
  /** How long the ride should take from assignment, seconds. */
  travelSeconds: number;
  /** Milliseconds. */
  createdAt: number;
  paidAt: number | null;
  acceptedAt: number | null;
  readyAt: number | null;
  assignedAt: number | null;
}

/** Null for a finished order. The first matching rule wins. */
export function classifyDelay(order: DelayInput, now: number): DelayReason | null {
  const { status, paid, hasRider } = order;
  const over = (since: number | null, seconds: number) => since !== null && now - since > seconds * 1000;

  if (status === 'DELIVERED' || status === 'CANCELLED') return null;
  if (!paid) return over(order.createdAt, PAYMENT_GRACE) ? 'PAYMENT_PENDING' : 'ON_TIME';
  if (status === 'PLACED' && over(order.paidAt, KITCHEN_LIMIT)) return 'RESTAURANT_SLOW';
  if (status === 'ACCEPTED' && over(order.acceptedAt, KITCHEN_LIMIT)) return 'RESTAURANT_SLOW';
  if (status === 'READY' && !hasRider) {
    if (order.offerExpired) return 'OFFERS_TIMED_OUT';
    if (over(order.readyAt, RIDER_SEARCH_LIMIT)) return 'NO_RIDER_AVAILABLE';
  }
  if (hasRider && over(order.assignedAt, order.travelSeconds + TRAVEL_GRACE)) return 'RIDER_EN_ROUTE_DELAY';
  return 'ON_TIME';
}

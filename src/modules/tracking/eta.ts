import { OFFLINE_AFTER_MS, type Point } from '../locations/store.ts';
import type { Status } from '../orders/schema.ts';

/** A rider's average speed in town. Straight lines, so this is deliberately modest. */
const METRES_PER_SECOND = 20 / 3.6;
const EARTH_RADIUS_M = 6_371_000;
/** Time a restaurant takes from accepting an order. */
const PREP_SECONDS = 600;
/** Assumed ride to the restaurant while nobody is assigned, so an estimate is never "now". */
export const PICKUP_SECONDS = 300;
/** A rider pings every 5 s: three missed and the position is old. */
export const STALE_AFTER_MS = 15_000;

export interface TrackedOrder {
  id: string;
  status: Status;
  rider_id: string | null;
  restaurant_id: string;
  restaurant: Point;
  delivery: Point;
  /** Milliseconds. */
  accepted_at: number | null;
  assigned_at: number | null;
  /** Past the dispatch age limit: nobody will be offered it, so there is nothing to estimate. */
  dispatch_stopped?: boolean;
}

export interface Position extends Point {
  /** When the ping arrived, server milliseconds. */
  at: number;
}

export interface Estimate {
  rider_location: Point | null;
  eta_seconds: number | null;
  /** "live" rides from the rider's position, "estimate" has no rider yet. */
  eta_basis: 'live' | 'estimate' | null;
  stale: boolean;
}

/** Seconds to ride between two points, by the great circle. */
export function ride(a: Point, b: Point): number {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return (2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(h))) / METRES_PER_SECOND;
}

function prepLeft(order: TrackedOrder, now: number): number {
  if (order.status === 'PLACED') return PREP_SECONDS;
  if (order.status !== 'ACCEPTED' || order.accepted_at === null) return 0;
  return Math.min(PREP_SECONDS, Math.max(0, PREP_SECONDS - (now - order.accepted_at) / 1000));
}

const pickedUp = (order: TrackedOrder) => order.status === 'PICKED_UP';

/**
 * Seconds until this order is delivered, riding from "start". "others" are the rider's open orders.
 * Served first: what the rider already carries while ours is not picked up, and whatever was accepted
 * before ours at the same stage.
 */
function liveSeconds(order: TrackedOrder, start: Point, others: TrackedOrder[], now: number): number {
  const ahead = others
    .filter((other) => other.id !== order.id)
    .filter((other) =>
      pickedUp(other) === pickedUp(order)
        ? (other.assigned_at ?? 0) < (order.assigned_at ?? 0)
        : pickedUp(other),
    )
    .sort((a, b) => (a.assigned_at ?? 0) - (b.assigned_at ?? 0));

  let here = start;
  let seconds = 0;
  let carrying = pickedUp(order);
  const goTo = (point: Point) => {
    seconds += ride(here, point);
    here = point;
  };
  for (const other of ahead) {
    if (!pickedUp(other)) {
      const sameKitchen = other.restaurant_id === order.restaurant_id;
      // One visit collects both orders, so there is no ride back for ours.
      if (!(sameKitchen && carrying)) goTo(other.restaurant);
      if (sameKitchen) carrying = true;
    }
    goTo(other.delivery);
  }
  if (!carrying) {
    goTo(order.restaurant);
    seconds = Math.max(seconds, prepLeft(order, now));
  }
  goTo(order.delivery);
  return seconds;
}

export function estimate(
  order: TrackedOrder,
  position: Position | null,
  others: TrackedOrder[],
  now: number,
): Estimate {
  if (order.status === 'DELIVERED' || order.status === 'CANCELLED') {
    return { rider_location: null, eta_seconds: null, eta_basis: null, stale: false };
  }
  if (order.rider_id === null) {
    if (order.status === 'READY' && order.dispatch_stopped) {
      return { rider_location: null, eta_seconds: null, eta_basis: null, stale: true };
    }
    const seconds = Math.max(PICKUP_SECONDS, prepLeft(order, now)) + ride(order.restaurant, order.delivery);
    return { rider_location: null, eta_seconds: Math.round(seconds), eta_basis: 'estimate', stale: true };
  }
  const location = position && { lat: position.lat, lng: position.lng };
  // Silent for so long the rider counts as offline: an ETA would be made up.
  if (!position || now - position.at > OFFLINE_AFTER_MS) {
    return { rider_location: location, eta_seconds: null, eta_basis: null, stale: true };
  }
  return {
    rider_location: location,
    eta_seconds: Math.round(liveSeconds(order, position, others, now)),
    eta_basis: 'live',
    stale: now - position.at > STALE_AFTER_MS,
  };
}

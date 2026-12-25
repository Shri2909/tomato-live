import { describe, expect, it } from 'vitest';
import { estimate, type Position, type TrackedOrder } from '../src/modules/tracking/eta.ts';

const NOW = 1_000_000_000_000;
/** Degrees of latitude for this many seconds of riding at 20 km/h. */
const north = (seconds: number) => ({ lat: (seconds * (20 / 3.6)) / 111_195, lng: 0 });

const order = (over: Partial<TrackedOrder> = {}): TrackedOrder => ({
  id: 'a',
  status: 'READY',
  rider_id: 'r',
  restaurant_id: 'x',
  restaurant: north(0),
  delivery: north(600),
  accepted_at: null,
  assigned_at: 2,
  ...over,
});
const at = (seconds: number, ageMs = 0): Position => ({ ...north(seconds), at: NOW - ageMs });
/** Distances are spherical, so a second either way is rounding. */
const eta = (result: { eta_seconds: number | null }, seconds: number) =>
  expect(Math.abs(result.eta_seconds! - seconds)).toBeLessThanOrEqual(1);

describe('estimate', () => {
  it('assumes 300 s to the restaurant while there is no rider, never less than the prep left', () => {
    const none = { rider_id: null, delivery: north(0) };
    eta(estimate(order({ ...none, status: 'PLACED' }), null, [], NOW), 600);
    eta(estimate(order({ ...none, status: 'ACCEPTED', accepted_at: NOW - 500_000 }), null, [], NOW), 300);
    eta(estimate(order(none), null, [], NOW), 300);
    expect(estimate(order(none), null, [], NOW)).toMatchObject({ eta_basis: 'estimate', stale: true, rider_location: null });
  });

  it('keeps the prep left within 0 and 600 whatever the clocks say', () => {
    const none = { rider_id: null, status: 'ACCEPTED' as const, delivery: north(0) };
    eta(estimate(order({ ...none, accepted_at: NOW + 60_000 }), null, [], NOW), 600);
    eta(estimate(order({ ...none, accepted_at: NOW - 3_600_000 }), null, [], NOW), 300);
  });

  it('before pickup rides to the restaurant and on; after pickup only to the customer', () => {
    eta(estimate(order(), at(-120), [], NOW), 720);
    eta(estimate(order({ status: 'PICKED_UP' }), at(500), [], NOW), 100);
  });

  it('serves a picked-up order, then one accepted earlier, before this one', () => {
    const carried = order({ id: 'b', status: 'PICKED_UP', restaurant_id: 'y', delivery: north(-60), assigned_at: 3 });
    // 60 s to the other customer, 60 back to the restaurant, 600 on.
    eta(estimate(order(), at(0), [carried], NOW), 720);

    const earlier = order({ id: 'b', restaurant_id: 'y', restaurant: north(100), delivery: north(200), assigned_at: 1 });
    // 100 + 100 for the other order, 200 back, 600 on.
    eta(estimate(order(), at(0), [earlier], NOW), 1000);
    // Accepted later: it waits its turn.
    eta(estimate(order(), at(0), [{ ...earlier, assigned_at: 3 }], NOW), 600);
  });

  it('picks up two orders of one restaurant in one visit', () => {
    const earlier = order({ id: 'b', delivery: north(100), assigned_at: 1 });
    // 100 to the first customer, 500 more to this one, no ride back.
    eta(estimate(order(), at(0), [earlier], NOW), 600);
  });

  it('marks an old position stale, and gives no ETA once the rider counts as offline', () => {
    expect(estimate(order(), at(0, 14_000), [], NOW)).toMatchObject({ stale: false, eta_basis: 'live' });
    const old = estimate(order(), at(0, 20_000), [], NOW);
    expect(old.stale).toBe(true);
    eta(old, 600);
    expect(estimate(order(), at(0, 61_000), [], NOW)).toMatchObject({ eta_seconds: null, stale: true });
    expect(estimate(order(), null, [], NOW)).toMatchObject({ eta_seconds: null, stale: true, rider_location: null });
  });

  it('gives nothing for a finished order', () => {
    for (const status of ['DELIVERED', 'CANCELLED'] as const) {
      expect(estimate(order({ status }), at(0), [], NOW)).toEqual({
        rider_location: null,
        eta_seconds: null,
        eta_basis: null,
        stale: false,
      });
    }
  });
});

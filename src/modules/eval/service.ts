import type pg from 'pg';
import { withTransaction } from '../../db/pool.ts';
import { insertRestaurants, insertRiders, insertUsers } from './repo.ts';

export interface ActorRequest {
  riders: number;
  restaurants: number;
  customers: number;
  near: { lat: number; lng: number };
  rider_capacity: number;
}

const RADIUS_METRES = 1_000;
const METRES_PER_DEGREE = 111_320;
const MAX_LAT = 85.05112878;

/** A random point within 1 km, kept inside the coordinates Redis GEO accepts. */
export function pointNear({ lat, lng }: { lat: number; lng: number }) {
  const distance = RADIUS_METRES * Math.sqrt(Math.random());
  const angle = 2 * Math.PI * Math.random();
  const north = (distance * Math.cos(angle)) / METRES_PER_DEGREE;
  const east = (distance * Math.sin(angle)) / (METRES_PER_DEGREE * Math.cos((lat * Math.PI) / 180));
  return {
    lat: Math.min(MAX_LAT, Math.max(-MAX_LAT, lat + north)),
    lng: ((((lng + east + 180) % 360) + 360) % 360) - 180,
  };
}

/** Creates throwaway actors with no email or password: their tokens are the only way in. */
export async function createActors(pool: pg.Pool, request: ActorRequest) {
  return withTransaction(pool, async (client) => {
    const riders = await insertUsers(client, 'rider', request.riders);
    const restaurants = await insertUsers(client, 'restaurant', request.restaurants);
    const customers = await insertUsers(client, 'customer', request.customers);

    const points = restaurants.map(() => pointNear(request.near));
    await insertRestaurants(
      client,
      restaurants,
      points.map((point) => point.lat),
      points.map((point) => point.lng),
    );
    await insertRiders(client, riders, request.rider_capacity);

    return { riders, restaurants, customers };
  });
}

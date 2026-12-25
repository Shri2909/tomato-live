import type { Redis } from 'ioredis';

/** Latest position of each rider. */
const GEO = 'riders:geo';
/** When each rider last pinged, in server milliseconds. */
const SEEN = 'riders:seen';

/** A rider silent for longer than this is offline. */
export const OFFLINE_AFTER_MS = 60_000;

export interface Point {
  lat: number;
  lng: number;
}

/**
 * Stores the latest position and the time it arrived, together. Pings carry no time of their own,
 * so the last to arrive wins. True if the rider was not in the position index before.
 */
export async function savePing(redis: Redis, riderId: string, { lat, lng }: Point, now = Date.now()): Promise<boolean> {
  // MULTI: nobody sees a position without its time. Redis wants longitude first.
  const results = await redis.multi().geoadd(GEO, lng, lat, riderId).zadd(SEEN, now, riderId).exec();
  const failed = results!.find(([error]) => error);
  if (failed) throw failed[0]!;
  return results![0]![1] === 1;
}

/**
 * Every rider within the radius who pinged in the last 60 s, nearest first. No COUNT: a limit
 * applied here, before full riders are removed, could hide a free one.
 */
export async function nearbyRiders(redis: Redis, { lat, lng }: Point, radiusKm: number, now = Date.now()): Promise<string[]> {
  const ids = (await redis.geosearch(GEO, 'FROMLONLAT', lng, lat, 'BYRADIUS', radiusKm, 'km', 'ASC')) as string[];
  if (ids.length === 0) return [];
  const seen = await redis.zmscore(SEEN, ...ids);
  return ids.filter((_, i) => Number(seen[i]) >= now - OFFLINE_AFTER_MS);
}

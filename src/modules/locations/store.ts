import type { Redis } from 'ioredis';
import { riderChannel } from '../tracking/publish.ts';

/** Latest position of each rider. */
const GEO = 'riders:geo';
/** When each rider last pinged, in server milliseconds. */
const SEEN = 'riders:seen';
/** Riders the database is known to have as online. Joined only after that write succeeds. */
const ONLINE = 'riders:online';

/** A rider silent for longer than this is offline. */
export const OFFLINE_AFTER_MS = 60_000;

export interface Point {
  lat: number;
  lng: number;
}

/**
 * Stores the latest position and the time it arrived, together. Pings carry no time of their own,
 * so the last to arrive wins. True if the database still has to be told the rider is online.
 */
export async function savePing(redis: Redis, riderId: string, { lat, lng }: Point, now = Date.now()): Promise<boolean> {
  // MULTI: nobody sees a position without its time. Redis wants longitude first.
  const results = await redis
    .multi()
    .geoadd(GEO, lng, lat, riderId)
    .zadd(SEEN, now, riderId)
    .sismember(ONLINE, riderId)
    // To whoever is following an order of this rider. Same round trip.
    .publish(riderChannel(riderId), JSON.stringify({ lat, lng, at: now }))
    .exec();
  const failed = results!.find(([error]) => error);
  if (failed) throw failed[0]!;
  return results![2]![1] === 0;
}

export async function rememberOnline(redis: Redis, riderId: string): Promise<void> {
  await redis.sadd(ONLINE, riderId);
}

export async function listedOnline(redis: Redis): Promise<string[]> {
  return redis.smembers(ONLINE);
}

/** Their next ping tells the database again. */
export async function forgetOnline(redis: Redis, riderIds: string[]): Promise<void> {
  if (riderIds.length > 0) await redis.srem(ONLINE, ...riderIds);
}

/**
 * Every rider within the radius who pinged in the last 60 s, nearest first. No COUNT: a limit
 * applied here, before full riders are removed, could hide a free one.
 */
export async function nearbyRiders(redis: Redis, { lat, lng }: Point, radiusKm: number, now = Date.now()): Promise<string[]> {
  const ids = (await redis.geosearch(GEO, 'FROMLONLAT', lng, lat, 'BYRADIUS', radiusKm, 'km', 'ASC')) as string[];
  return stillSeen(redis, ids, now);
}

/** Of these, the riders who have pinged in the last 60 s, in the order given. */
export async function stillSeen(redis: Redis, riderIds: string[], now = Date.now()): Promise<string[]> {
  if (riderIds.length === 0) return [];
  const seen = await redis.zmscore(SEEN, ...riderIds);
  return riderIds.filter((_, i) => Number(seen[i]) >= now - OFFLINE_AFTER_MS);
}

/** Latest position and its time, for those Redis knows. */
export async function positionsOf(redis: Redis, riderIds: string[]): Promise<Map<string, Point & { at: number }>> {
  const found = new Map<string, Point & { at: number }>();
  if (riderIds.length === 0) return found;
  const [[geoError, points], [seenError, seen]] = (await redis
    .multi()
    .geopos(GEO, ...riderIds)
    .zmscore(SEEN, ...riderIds)
    .exec()) as [[Error | null, ([string, string] | null)[]], [Error | null, (string | null)[]]];
  if (geoError || seenError) throw geoError ?? seenError;
  riderIds.forEach((id, i) => {
    const point = points[i];
    if (point && seen[i]) found.set(id, { lng: Number(point[0]), lat: Number(point[1]), at: Number(seen[i]) });
  });
  return found;
}

/** Riders whose last ping is older than 60 s. A batch at a time; the next sweep takes the rest. */
export async function silentRiders(redis: Redis, now: number): Promise<string[]> {
  return redis.zrangebyscore(SEEN, '-inf', `(${now - OFFLINE_AFTER_MS}`, 'LIMIT', 0, 500);
}

/** The ones Redis has no ping time for, as after a restart. */
export async function unknownRiders(redis: Redis, riderIds: string[]): Promise<string[]> {
  if (riderIds.length === 0) return [];
  const seen = await redis.zmscore(SEEN, ...riderIds);
  return riderIds.filter((_, i) => seen[i] === null);
}

// One script, so no ping can land between looking at a rider and removing them.
const REMOVE_IF_SILENT = `
local fresh = {}
for i = 2, #ARGV do
  redis.call('SREM', KEYS[3], ARGV[i])
  local seen = redis.call('ZSCORE', KEYS[2], ARGV[i])
  if seen and tonumber(seen) >= tonumber(ARGV[1]) then
    table.insert(fresh, ARGV[i])
  else
    redis.call('ZREM', KEYS[1], ARGV[i])
    redis.call('ZREM', KEYS[2], ARGV[i])
  end
end
return fresh`;

/** Removes those still silent and returns those who have pinged since. */
export async function removeSilent(redis: Redis, riderIds: string[], now: number): Promise<string[]> {
  return (await redis.eval(REMOVE_IF_SILENT, 3, GEO, SEEN, ONLINE, now - OFFLINE_AFTER_MS, ...riderIds)) as string[];
}

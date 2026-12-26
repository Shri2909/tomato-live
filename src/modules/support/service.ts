import type { Redis } from 'ioredis';
import type pg from 'pg';
import { AppError } from '../../errors.ts';
import type { Identity } from '../../plugins/auth.ts';
import { OFFLINE_AFTER_MS, positionsOf } from '../locations/store.ts';
import { estimate, ride, PICKUP_SECONDS, STALE_AFTER_MS, type Position } from '../tracking/eta.ts';
import { orderWithStops } from '../tracking/repo.ts';
import { classifyDelay } from './delay.ts';
import {
  cannotLine,
  choiceByWords,
  languageOf,
  renderChoose,
  renderNoOrder,
  renderOrder,
  TOOLS,
  withRequest,
  type Choice,
  type Facts,
  type Step,
  type Voice,
} from './render.ts';
import { allOpenFacts, findFacts, latestOrderId, openFactsOf, type OrderFacts } from './repo.ts';

/** How many open orders are listed when it is not clear which one is meant. */
const LISTED = 3;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const WHOLE_UUID = new RegExp(`^${UUID.source}$`, 'i');

export interface SupportDeps {
  db: pg.Pool;
  redis?: Redis;
}

/** The same reply for an order that is someone else's and one that does not exist. */
const notFound = () => new AppError(404, 'NOT_FOUND', 'Order not found');

/** Positions by rider. Null when they cannot be read. */
async function positions(redis: Redis | undefined, riderIds: string[]): Promise<Map<string, Position> | null> {
  if (!redis) return null;
  try {
    return riderIds.length ? await positionsOf(redis, riderIds) : new Map();
  } catch {
    return null;
  }
}

type Rider = 'seen' | 'old' | 'silent' | 'unknown';

/** What we know of the assigned rider's position. Unreadable positions are not the rider's silence. */
function riderState(found: Map<string, Position> | null, riderId: string | null, now: number): Rider {
  if (riderId === null) return 'seen';
  if (found === null) return 'unknown';
  const position = found.get(riderId);
  if (!position || now - position.at > OFFLINE_AFTER_MS) return 'silent';
  return now - position.at > STALE_AFTER_MS ? 'old' : 'seen';
}

function factsFrom(row: OrderFacts, rider: Rider, now: number): Facts {
  const ms = (date: Date | null) => date?.getTime() ?? null;
  const hasRider = row.rider_id !== null;
  const open = row.status !== 'DELIVERED' && row.status !== 'CANCELLED';
  const delay = classifyDelay(
    {
      status: row.status,
      paid: row.paid,
      hasRider,
      offerExpired: row.offer_expired,
      travelSeconds:
        PICKUP_SECONDS +
        ride({ lat: row.restaurant_lat, lng: row.restaurant_lng }, { lat: row.delivery_lat, lng: row.delivery_lng }),
      createdAt: row.created_at.getTime(),
      paidAt: ms(row.paid_at),
      acceptedAt: ms(row.accepted_at),
      readyAt: ms(row.ready_at),
      assignedAt: ms(row.assigned_at),
    },
    now,
  );
  const steps: [Step['step'], Date | null][] = [
    ['placed', row.created_at],
    ['paid', row.paid ? row.paid_at : null],
    ['accepted', row.accepted_at],
    ['ready', row.ready_at],
    ['assigned', row.assigned_at],
    ['picked_up', row.picked_up_at],
    ['delivered', row.delivered_at],
    ['cancelled', row.cancelled_at],
  ];
  return {
    id: row.id,
    status: row.status,
    paid: row.paid,
    hasRider,
    riderSilent: open && rider === 'silent',
    positionUnknown: open && rider === 'unknown',
    positionOld: open && rider === 'old',
    offerPending: row.offer_pending,
    etaSeconds: null,
    delay,
    dispatchStopped: row.dispatch_stopped,
    timeline: steps.flatMap(([step, at]) => (at ? [{ step, at: at.getTime() }] : [])),
  };
}

/** One order as it is now, with an arrival time only when one can honestly be given. */
async function readOrder({ db, redis }: SupportDeps, orderId: string, customerId: string | null): Promise<Facts> {
  for (let attempt = 1; ; attempt++) {
    const row = await findFacts(db, orderId, customerId);
    if (!row) throw notFound();
    const stops = await orderWithStops(db, orderId);
    const own = stops.find((stop) => stop.id === row.id);
    // The order changed between the two reads: read both again.
    if (own?.version !== row.version && attempt < 3) continue;

    const found = await positions(redis, row.rider_id ? [row.rider_id] : []);
    const position = row.rider_id ? found?.get(row.rider_id) : undefined;
    const now = Date.now();
    const facts = factsFrom(row, riderState(found, row.rider_id, now), now);
    const misleading =
      !row.paid ||
      facts.delay === 'RESTAURANT_SLOW' ||
      // Nobody is coming yet, so any time would rest on finding one.
      (!facts.hasRider && (facts.dispatchStopped || facts.delay === 'NO_RIDER_AVAILABLE' || facts.delay === 'OFFERS_TIMED_OUT')) ||
      facts.riderSilent ||
      facts.positionUnknown ||
      own?.version !== row.version;
    if (own && !misleading) facts.etaSeconds = estimate(own, position ?? null, stops, now).eta_seconds;
    return facts;
  }
}

export interface Answer {
  answer: string;
  order_id: string | null;
  status: Facts['status'] | null;
  delay_reason: Facts['delay'];
  eta_seconds: number | null;
  tool_calls: string[];
  source: 'llm' | 'template';
  as_of: string;
}

const about = (answer: string, facts: Facts | null, toolCalls: string[], source: Answer['source']): Answer => ({
  answer,
  order_id: facts?.id ?? null,
  status: facts?.status ?? null,
  delay_reason: facts?.delay ?? null,
  eta_seconds: facts?.etaSeconds ?? null,
  tool_calls: toolCalls,
  source,
  as_of: new Date().toISOString(),
});

export async function answer(
  deps: SupportDeps,
  choose: (question: string) => Promise<Choice | null>,
  user: Identity,
  question: string,
  orderId: string | undefined,
): Promise<Answer> {
  const admin = user.role === 'admin';
  const owner = admin ? null : user.sub;
  const voice: Voice = { lang: languageOf(question), admin };

  // Which order is decided here, by code, and checked against the caller before the model hears anything.
  const named = orderId ?? question.match(UUID)?.[0];
  let target = named?.toLowerCase();
  let several: OrderFacts[] = [];
  if (target !== undefined) {
    if (!WHOLE_UUID.test(target) || !(await findFacts(deps.db, target, owner))) throw notFound();
  } else if (!admin) {
    const open = await openFactsOf(deps.db, user.sub, LISTED + 1);
    if (open.length > 1) several = open;
    target = open[0]?.id ?? (await latestOrderId(deps.db, user.sub));
  }
  if (target === undefined) return about(renderNoOrder(choiceByWords(question), voice), null, [], 'template');

  const picked = await choose(question);
  const { choice, also } = withRequest(picked ?? choiceByWords(question), question);
  const source = picked ? 'llm' : 'template';
  // Named for the lookups whose result is in the answer, and no others.
  const toolCalls =
    choice.tool === TOOLS.cannot ? [TOOLS.cannot, TOOLS.status] : also ? [TOOLS.cannot, choice.tool] : [choice.tool];
  const refused = (text: string) => (also ? `${cannotLine(voice, also)} ${text}` : text);
  // Read after the model has answered, so nothing that changed while it was thinking is reported.
  if (several.length) {
    const listed = await Promise.all(several.slice(0, LISTED).map((row) => readOrder(deps, row.id, owner)));
    return about(refused(renderChoose(listed, several.length > LISTED, choice, voice)), null, toolCalls, source);
  }
  const facts = await readOrder(deps, target, owner);
  return about(refused(renderOrder(facts, choice, voice)), facts, toolCalls, source);
}

const MAX_LISTED_DELAYS = 100;

/** Open orders that are late or whose rider has gone quiet: paid ones first, then oldest. Rules only. */
export async function delays({ db, redis }: SupportDeps) {
  const rows = await allOpenFacts(db);
  const found = await positions(redis, [...new Set(rows.flatMap((row) => row.rider_id ?? []))]);
  const now = Date.now();
  return rows
    .map((row) => {
      // With positions unreadable nobody is called silent: it would flag every rider.
      const facts = factsFrom(row, riderState(found, row.rider_id, now), now);
      return {
        order_id: row.id,
        status: row.status,
        delay_reason: facts.delay,
        waiting_seconds: Math.round((now - row.created_at.getTime()) / 1000),
        rider_silent: facts.riderSilent,
      };
    })
    .filter((order) => order.delay_reason !== 'ON_TIME' || order.rider_silent)
    .slice(0, MAX_LISTED_DELAYS);
}

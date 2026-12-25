import type { Role } from '../../plugins/auth.ts';
import type { Status } from './schema.ts';

/** The only legal status changes: for each target, who may ask for it and from which status. */
const RULES: Record<Status, Partial<Record<Role, readonly Status[]>>> = {
  PLACED: {},
  ACCEPTED: { restaurant: ['PLACED'] },
  READY: { restaurant: ['ACCEPTED'] },
  PICKED_UP: { rider: ['READY'] },
  DELIVERED: { rider: ['PICKED_UP'] },
  CANCELLED: {
    customer: ['PLACED'],
    restaurant: ['PLACED', 'ACCEPTED', 'READY'],
    admin: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP'],
  },
};

/** "forbidden": this role may never ask for that. "illegal": not from the status the order is in. */
export function checkTransition(role: Role, from: Status, to: Status): 'ok' | 'forbidden' | 'illegal' {
  // Orders only start as PLACED, so asking for it is out of order for everyone.
  if (to === 'PLACED') return 'illegal';
  const allowed = RULES[to][role];
  if (!allowed) return 'forbidden';
  return allowed.includes(from) ? 'ok' : 'illegal';
}

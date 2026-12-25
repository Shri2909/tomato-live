import { z } from 'zod';
import { AppError } from './errors.ts';

const uuid = z.uuid();

/** An id that is not a uuid cannot exist, so answer 404 before it reaches the database. */
export function parseId(value: string): string {
  if (!uuid.safeParse(value).success) throw new AppError(404, 'NOT_FOUND', 'Not found');
  return value;
}

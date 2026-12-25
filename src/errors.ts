import { hasZodFastifySchemaValidationErrors, isResponseSerializationError } from 'fastify-type-provider-zod';
import { z } from 'zod';

/** An error we expect and can explain to the caller. Anything else is a bug. */
export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly headers: Record<string, string>;

  constructor(status: number, code: string, message: string, headers: Record<string, string> = {}) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

export const errorSchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});

export const errorBody = (code: string, message: string) => ({ error: { code, message } });

const CODE_BY_STATUS: Record<number, string> = {
  400: 'VALIDATION_ERROR',
  401: 'UNAUTHENTICATED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
  429: 'RATE_LIMITED',
};

const CONFLICT_SQLSTATES = new Set(['23505', '23514']);
// A NUL byte or a broken character in caller-supplied text.
const BAD_TEXT_SQLSTATES = new Set(['22021', '22P05']);
// Lock/statement timeout, serialization failure, deadlock, server shutting down or full.
const BUSY_SQLSTATES = new Set(['55P03', '57014', '40001', '40P01', '53300', '57P01', '57P03']);
const NETWORK_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'ETIMEDOUT', 'EAI_AGAIN']);
const UNAVAILABLE_MESSAGES = [
  'timeout exceeded when trying to connect',
  'Connection terminated',
  'not queryable', // the connection died between two statements
  "Stream isn't writeable",
  'Command timed out',
  'Query read timeout',
  'max retries per request',
];

export function isUnavailable(error: unknown): boolean {
  const { code = '', message = '' } = error as { code?: string; message?: string };
  return (
    BUSY_SQLSTATES.has(code) ||
    NETWORK_CODES.has(code) ||
    /^08[0-9A-Z]{3}$/.test(code) ||
    UNAVAILABLE_MESSAGES.some((part) => message.includes(part))
  );
}

export function describeError(error: unknown): { status: number; code: string; message: string } {
  if (error instanceof AppError) return { status: error.status, code: error.code, message: error.message };

  if (hasZodFastifySchemaValidationErrors(error)) {
    const where = (error as { validationContext?: string }).validationContext ?? 'request';
    const message = error.validation.map((issue) => `${where}${issue.instancePath} ${issue.message}`).join('; ');
    return { status: 400, code: 'VALIDATION_ERROR', message };
  }

  const internal = { status: 500, code: 'INTERNAL', message: 'Something went wrong' };
  if (isResponseSerializationError(error)) return internal;

  if (isUnavailable(error)) return { status: 503, code: 'UNAVAILABLE', message: 'Temporarily unavailable, try again' };

  const { code, statusCode, message } = error as { code?: string; statusCode?: number; message?: string };
  if (code && BAD_TEXT_SQLSTATES.has(code)) {
    return { status: 400, code: 'VALIDATION_ERROR', message: 'Text contains characters that cannot be stored' };
  }
  if (code && CONFLICT_SQLSTATES.has(code)) {
    return { status: 409, code: 'CONFLICT', message: 'The request conflicts with the current state' };
  }
  if (statusCode && statusCode >= 400 && statusCode < 500) {
    return { status: statusCode, code: CODE_BY_STATUS[statusCode] ?? 'BAD_REQUEST', message: message ?? 'Bad request' };
  }
  return internal;
}

import { createHmac, timingSafeEqual } from 'node:crypto';

/** How far the signed time may be from ours, either way. */
const TOLERANCE_SECONDS = 300;

/** Hex HMAC-SHA256 of "<t>.<raw body>". The key is the secret exactly as given, "whsec_" included. */
export function sign(secret: string, t: number | string, rawBody: Buffer): string {
  return createHmac('sha256', secret).update(`${t}.`).update(rawBody).digest('hex');
}

/**
 * Checks "t=<unix seconds>,v1=<hex>" against the bytes received. Returns why it failed, for our
 * log only, or null if the request is genuine and recent.
 */
export function checkSignature(
  secret: string,
  header: string | string[] | undefined,
  rawBody: Buffer,
  nowSeconds: number,
): string | null {
  if (typeof header !== 'string') return 'header missing';

  const times: string[] = [];
  const signatures: Buffer[] = [];
  for (const part of header.split(',')) {
    const [name, ...rest] = part.trim().split('=');
    const value = rest.join('=');
    if (name === 't') times.push(value);
    // Exactly 64 hex characters: timingSafeEqual throws if the lengths differ.
    else if (name === 'v1' && /^[0-9a-f]{64}$/i.test(value)) signatures.push(Buffer.from(value, 'hex'));
  }
  const [t, second] = times;
  if (t === undefined || second !== undefined || !/^\d{1,12}$/.test(t) || signatures.length === 0) {
    return 'header malformed';
  }

  const expected = Buffer.from(sign(secret, t, rawBody), 'hex');
  if (!signatures.some((signature) => timingSafeEqual(signature, expected))) return 'signature does not match';
  if (Math.abs(nowSeconds - Number(t)) > TOLERANCE_SECONDS) return 'timestamp outside the window';
  return null;
}

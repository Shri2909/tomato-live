import { describe, expect, it } from 'vitest';
import { checkSignature, sign } from '../src/modules/payments/signature.ts';

const secret = 'whsec_dummy_for_tests';
const t = 1798200000;
const body = Buffer.from(
  '{"id":"evt_1","type":"payment.succeeded","data":{"order_id":"3f0c8a52-5d2b-4a57-9a43-6f1f2f6f0b11","amount":400}}',
);
// Computed once outside this code, so signing and checking cannot be wrong together.
const vector = '67d8e753fde8e1a3da7aeb35f29f53df939f2fc3a2824a8007446b045ac379d6';
const check = (header: string | undefined, now = t, raw = body) => checkSignature(secret, header, raw, now);

describe('webhook signature', () => {
  it('matches a fixed vector', () => {
    expect(sign(secret, t, body)).toBe(vector);
    expect(check(`t=${t},v1=${vector}`)).toBeNull();
  });

  it('accepts uppercase hex, spaces around commas, any order and extra parts', () => {
    expect(check(`t=${t},v1=${vector.toUpperCase()}`)).toBeNull();
    expect(check(` t=${t} , v1=${vector} `)).toBeNull();
    expect(check(`v1=${vector},t=${t}`)).toBeNull();
    expect(check(`t=${t},v0=zz,v1=${'0'.repeat(64)},v1=${vector},`)).toBeNull();
  });

  it.each([
    undefined,
    '',
    'nonsense',
    `v1=${vector}`,
    `t=${t}`,
    `t=${t},v1=abc`,
    `t=${t},v1=${'g'.repeat(64)}`,
    `t = ${t},v1=${vector}`,
    `t=${t},v1 = ${vector}`,
    `t=abc,v1=${vector}`,
    `t=${t},t=${t},v1=${vector}`,
    `t=${t},v1=${vector}, t=${t},v1=${vector}`,
  ])('refuses the header %j', (header) => {
    expect(check(header)).not.toBeNull();
  });

  it('refuses a changed body, time or secret', () => {
    expect(check(`t=${t},v1=${vector}`, t, Buffer.concat([body, Buffer.from(' ')]))).toBe('signature does not match');
    expect(check(`t=${t + 1},v1=${vector}`)).toBe('signature does not match');
    expect(checkSignature('other', `t=${t},v1=${vector}`, body, t)).toBe('signature does not match');
  });

  it('allows 300 seconds either way and no more', () => {
    const header = `t=${t},v1=${vector}`;
    expect(check(header, t + 300)).toBeNull();
    expect(check(header, t - 300)).toBeNull();
    expect(check(header, t + 301)).toBe('timestamp outside the window');
    expect(check(header, t - 301)).toBe('timestamp outside the window');
  });
});

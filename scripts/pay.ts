/**
 * Pays an order of the demo customer, as the mock provider would.
 *   read -rs WEBHOOK_SECRET && export WEBHOOK_SECRET
 *   node scripts/pay.ts https://tomato-live-9em7.onrender.com <order-id>
 * The secret is read from the environment and never printed.
 */
import { randomUUID } from 'node:crypto';
import { DEMO_ACCOUNTS } from '../src/modules/auth/seed.ts';
import { sign } from '../src/modules/payments/signature.ts';

const [base, orderId] = process.argv.slice(2);
const secret = process.env.WEBHOOK_SECRET?.trim();
if (!base || !orderId || !secret) {
  console.error('usage: WEBHOOK_SECRET=... node scripts/pay.ts <base-url> <order-id>');
  process.exit(1);
}

async function call(path: string, init: RequestInit = {}) {
  const response = await fetch(new URL(path, base), init);
  return { status: response.status, body: await response.json() };
}

const { email, password } = DEMO_ACCOUNTS.find((account) => account.role === 'customer')!;
const login = await call('/api/auth/login', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email, password }),
});
if (login.status !== 200) throw new Error(`login failed: ${login.status}`);

const order = await call(`/api/orders/${orderId}`, { headers: { authorization: `Bearer ${login.body.token}` } });
if (order.status !== 200) throw new Error(`could not read the order: ${order.status} ${JSON.stringify(order.body)}`);

const body = JSON.stringify({
  id: `evt_${randomUUID()}`,
  type: 'payment.succeeded',
  data: { order_id: orderId, amount: order.body.total },
});
const t = Math.floor(Date.now() / 1000);
const paid = await call('/api/payments/webhook', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-signature': `t=${t},v1=${sign(secret, t, Buffer.from(body))}` },
  body,
});
console.log(paid.status, JSON.stringify(paid.body));
process.exit(paid.status === 200 ? 0 : 1);

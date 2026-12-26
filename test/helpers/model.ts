import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

export type Reply = { status?: number; headers?: Record<string, string>; body?: string; delayMs?: number; before?: () => Promise<unknown> };

export const call = (name: string, args: unknown = {}) => ({
  id: 'call_1',
  type: 'function',
  function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
});

export const completion = (calls: unknown[], content: string | null = null, finish = 'tool_calls'): Reply => ({
  body: JSON.stringify({ choices: [{ finish_reason: finish, message: { role: 'assistant', content, tool_calls: calls } }] }),
});

/** A model that answers whatever the test tells it to, and remembers what it was sent. */
export async function startModel() {
  const sent: { headers: Record<string, unknown>; body: any; text: string }[] = [];
  const state = { reply: completion([call('get_order_status')]) as Reply };
  const server = createServer((request, response) => {
    let text = '';
    request.on('data', (chunk) => (text += chunk));
    request.on('end', async () => {
      sent.push({ headers: request.headers, body: JSON.parse(text), text });
      const reply = state.reply;
      await reply.before?.();
      if (reply.delayMs) await sleep(reply.delayMs, undefined, { ref: false });
      response.writeHead(reply.status ?? 200, { 'content-type': 'application/json', ...reply.headers });
      response.end(reply.body ?? '{"error":{"type":"x","message":"x"}}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    sent,
    state,
    reset: () => {
      sent.length = 0;
      state.reply = completion([call('get_order_status')]);
    },
    stop: () => (server.closeAllConnections(), server.close()),
  };
}

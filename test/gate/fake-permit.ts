// A stand-in for tool-permit's MCP endpoint, behind the gate's transport. It refuses what the
// real one refuses before it looks at a call: another address, method, header, key or field.
import assert from 'node:assert/strict';
import { z } from 'zod';
import type { Outbound, Transport } from '../../src/gate/network.ts';

export const permitUrl = 'https://permit.example.com/mcp/home';
export const agentKey = 'tpk_' + 'k'.repeat(43);

const meta = z.record(z.string(), z.unknown()).optional();
const envelope = z.discriminatedUnion('method', [
  z.strictObject({
    jsonrpc: z.literal('2.0'),
    id: z.number().int(),
    method: z.literal('tools/list'),
    params: z.strictObject({ cursor: z.string().optional(), _meta: meta }).optional(),
  }),
  z.strictObject({
    jsonrpc: z.literal('2.0'),
    id: z.number().int(),
    method: z.literal('tools/call'),
    params: z.strictObject({
      name: z.string(),
      arguments: z.record(z.string(), z.unknown()).optional(),
      _meta: meta,
    }),
  }),
]);
export type ToolCall = { name: string; arguments?: Record<string, unknown> };

export function toolResult(text: string, call?: { id: string; status: string }, isError = false) {
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError } : {}),
    ...(call ? { _meta: { 'tool-permit/call': call } } : {}),
  };
}

const tools = [
  { name: 'aws__request', description: 'Sends one request to AWS.', inputSchema: {} },
  { name: 'code__request', description: 'Sends one request to api.github.com.', inputSchema: {} },
  { name: 'mail__send_message', description: 'Sends mail.', inputSchema: {} },
  { name: 'check_call', description: 'Gets an outcome.', inputSchema: {} },
];

export function fakePermit(run: (call: ToolCall) => unknown | Promise<unknown>) {
  const calls: ToolCall[] = [];
  const sent: Outbound[] = [];
  let lists = 0;
  const transport: Transport = async (req, stats) => {
    sent.push(req);
    const reply = (status: number, body: unknown) => {
      const data = Buffer.from(JSON.stringify(body));
      stats.status = status;
      stats.bytesIn = data.length;
      return { status, headers: { 'content-type': 'application/json' }, body: data };
    };
    const refuse = (status: number, message: string) =>
      reply(status, { jsonrpc: '2.0', error: { code: -32600, message }, id: null });
    assert.equal(req.url.href, permitUrl);
    assert.equal(req.method, 'POST');
    assert.deepEqual(Object.keys(req.headers!).sort(), ['accept', 'authorization', 'content-type']);
    if (req.headers!.authorization !== 'Bearer ' + agentKey) return refuse(401, 'Unauthorized');
    if (req.body!.length > 256 * 1024) return refuse(413, 'Request too large: at most 256 KiB');
    // Its transport answers with JSON, and wants a client that also reads streams.
    assert.equal(req.headers!.accept, 'application/json, text/event-stream');
    const parsed = envelope.safeParse(JSON.parse(req.body!.toString()));
    if (!parsed.success) return refuse(400, 'Invalid Request');
    const { id, method } = parsed.data;
    if (method === 'tools/list') {
      lists++;
      return reply(200, { jsonrpc: '2.0', id, result: { tools } });
    }
    calls.push(parsed.data.params);
    return reply(200, { jsonrpc: '2.0', id, result: await run(parsed.data.params) });
  };
  return { transport, calls, sent, lists: () => lists };
}

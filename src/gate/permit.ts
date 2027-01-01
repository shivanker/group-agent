import { z } from 'zod';
import { defaultRoom } from '../shared/gateway.ts';
import type { ApiAnswer, ApiCheck, ApiConnection, ApiRequest } from '../shared/permit.ts';
import { Denied, type Audit } from './audit.ts';
import { send, type Transport } from './network.ts';
import { fitting } from './room.ts';

export type PermitPolicy = {
  audit: Audit;
  /** The one address and the agent key. "listed" keeps the last list of connections. */
  permit?: { url: URL; key: string; listed?: { time: number; connections: ApiConnection[] } };
  transport?: Transport;
};

const suffix = '__request';
const listing = z.object({
  tools: z.array(z.object({ name: z.string(), description: z.string().default('') })),
});
const answered = z
  .object({
    isError: z.boolean().optional(),
    content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
    _meta: z
      .object({
        'tool-permit/call': z
          .object({ id: z.string().min(1).max(64), status: z.string().min(1).max(32) })
          .optional(),
      })
      .optional(),
  })
  // Without a stored call there is only an error. Never read anything else as a result.
  .refine((result) => result.isError || result._meta?.['tool-permit/call']);
const refusal = z.object({ error: z.object({ message: z.string() }) });

// One self-contained request, without a handshake or a session. tool-permit accepts this from
// clients of the older protocol, and its envelope allows no field besides these.
function ask<T>(
  { audit, permit, transport = send }: PermitPolicy,
  trace: string,
  operation: 'api' | 'api-check' | 'api-list',
  rpc: { method: 'tools/list' } | { method: 'tools/call'; params: Record<string, unknown> },
  schema: z.ZodType<T>,
  api?: Pick<ApiRequest, 'connection' | 'method' | 'path'>,
): Promise<{ result: T } | { refused: string }> {
  if (!permit) throw new Denied('tool-permit disabled');
  const { url, key } = permit;
  const method = api?.method ?? 'POST';
  return audit.track(
    { trace, operation, provider: 'tool-permit', url, method, api },
    async (progress) => {
      const response = await transport(
        {
          url,
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + key,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, ...rpc })),
          // tool-permit holds a call for up to 45 seconds while its owner decides.
          timeoutMs: rpc.method === 'tools/call' ? 55_000 : 10_000,
          // An answer carries up to 1 MiB of text, which can grow when it is escaped.
          maxBytes: 8 * 1024 * 1024,
        },
        progress,
      );
      const data: unknown = JSON.parse(response.body.toString('utf8'));
      // It refuses a request with one of these before it looks at the call.
      if (response.status >= 400 && response.status < 500)
        return {
          refused: `HTTP ${response.status}: ${refusal.parse(data).error.message.slice(0, 500)}`,
        };
      if (response.status !== 200) throw new Error('tool-permit request failed');
      return { result: z.object({ id: z.literal(1), result: schema }).parse(data).result };
    },
  );
}

/** The connections that the owner granted to this agent key, at most a minute old. */
export async function apiConnections(policy: PermitPolicy, trace: string) {
  const { permit } = policy;
  if (permit?.listed && Date.now() - permit.listed.time < 60_000) return permit.listed.connections;
  const answer = await ask(policy, trace, 'api-list', { method: 'tools/list' }, listing);
  if ('refused' in answer) throw new Error('tool-permit refused its list');
  const connections = answer.result.tools
    .filter((tool) => tool.name.endsWith(suffix))
    .map(({ name, description }) => ({
      name: name.slice(0, -suffix.length),
      description: description.length > 800 ? description.slice(0, 800) + '…' : description,
    }));
  permit!.listed = { time: Date.now(), connections };
  return connections;
}

// Cut the text to the room that the caller has for the whole answer as JSON. The note about it
// stands before the text, and with the ID and the status it takes less than 300 characters.
function fit(text: string, room: number) {
  const end = fitting(text, room - 300);
  return end === text.length
    ? text
    : `[Cut to fit: these are the first ${end} of ${text.length} characters. Ask for less at a time to see the rest.]\n${text.slice(0, end)}`;
}

async function call(
  policy: PermitPolicy,
  trace: string,
  operation: 'api' | 'api-check',
  params: { name: string; arguments: Record<string, unknown> },
  api: Pick<ApiRequest, 'connection' | 'method' | 'path'>,
  room: number,
): Promise<ApiAnswer> {
  const answer = await ask(
    policy,
    trace,
    operation,
    { method: 'tools/call', params },
    answered,
    api,
  );
  if ('refused' in answer) return { status: 'refused', text: answer.refused };
  const { content, _meta } = answer.result;
  const stored = _meta?.['tool-permit/call'];
  const text = fit(content.map((block) => block.text ?? '').join('\n'), room);
  return stored ? { ...stored, text } : { status: 'refused', text };
}

/** Hands over one request, once. tool-permit adds the credentials, or refuses, or asks its owner. */
export function requestApi(
  policy: PermitPolicy,
  trace: string,
  request: ApiRequest,
  room = defaultRoom,
) {
  const { connection, ...fields } = request;
  return call(
    policy,
    trace,
    'api',
    { name: connection + suffix, arguments: fields },
    { connection, method: request.method, path: request.path },
    room,
  );
}

/** Reads the outcome of an earlier request. It never sends that request again. */
export function checkApi(
  policy: PermitPolicy,
  trace: string,
  { id, ...api }: ApiCheck,
  room = defaultRoom,
) {
  return call(policy, trace, 'api-check', { name: 'check_call', arguments: { id } }, api, room);
}

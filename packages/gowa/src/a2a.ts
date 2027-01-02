import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { agentRequest } from '../../../src/shared/agents.ts';
import { callLocal, type Endpoint } from '../../../src/shared/rpc.ts';

// Another agent's question, as the router passes it on: A2A over JSON-RPC, answered from this
// agent's chat and memory by the core, which writes nothing. A task is answered at once as
// working and fetched later with GetTask. Tasks live in memory only: after a restart the caller
// hears that the task is not found. A group's agent takes no hand-offs.

const keepMs = 3600_000;
const envelope = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string().max(128), z.number()]),
  method: z.string().max(64),
  params: z.unknown(),
});
const sendParams = z.object({
  message: z.object({
    messageId: z.string().min(1).max(128),
    parts: z.array(z.object({ text: agentRequest.shape.text })).length(1),
    metadata: z.object({
      kind: agentRequest.shape.kind,
      from: agentRequest.shape.agent,
    }),
  }),
});
const getParams = z.object({ id: z.string().min(1).max(64) });

type State =
  'TASK_STATE_WORKING' | 'TASK_STATE_COMPLETED' | 'TASK_STATE_FAILED' | 'TASK_STATE_REJECTED';
type Task = {
  id: string;
  status: { state: State; message?: { role: 'ROLE_AGENT'; parts: [{ text: string }] } };
  artifacts?: [{ artifactId: string; parts: [{ text: string }] }];
};

const said = (text: string) => ({
  role: 'ROLE_AGENT' as const,
  parts: [{ text }] as [{ text: string }],
});

export function answerAgents(options: {
  core: Endpoint;
  mode: 'intake' | 'live';
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  const tasks = new Map<string, { task: Task; ended?: number }>();
  const byMessage = new Map<string, string>();

  function prune() {
    for (const [id, entry] of tasks)
      if (entry.ended !== undefined && now() - entry.ended > keepMs) tasks.delete(id);
    for (const [message, id] of byMessage) if (!tasks.has(id)) byMessage.delete(message);
  }
  function end(id: string, task: Task) {
    tasks.set(id, { task, ended: now() });
  }

  function send(params: z.infer<typeof sendParams>): Task {
    const { messageId, parts, metadata } = params.message;
    const seen = byMessage.get(messageId);
    const known = seen && tasks.get(seen);
    if (known) return known.task;
    const id = randomBytes(16).toString('base64url');
    byMessage.set(messageId, id);
    if (options.mode !== 'live') {
      const task: Task = {
        id,
        status: { state: 'TASK_STATE_REJECTED', message: said('This agent is not answering yet.') },
      };
      end(id, task);
      return task;
    }
    const task: Task = { id, status: { state: 'TASK_STATE_WORKING' } };
    tasks.set(id, { task });
    const trace = randomBytes(16).toString('hex');
    const question = { from: metadata.from, question: parts[0]!.text, trace };
    callLocal(options.core, '/v1/ask', question)
      .then((reply) => {
        const text = z
          .object({ text: z.string().min(1) })
          .parse(reply)
          .text.slice(0, 100_000);
        end(id, {
          id,
          status: { state: 'TASK_STATE_COMPLETED' },
          artifacts: [{ artifactId: 'answer', parts: [{ text }] }],
        });
      })
      .catch(() =>
        end(id, {
          id,
          status: { state: 'TASK_STATE_FAILED', message: said('The agent could not answer.') },
        }),
      );
    return task;
  }

  return {
    /** Answers one JSON-RPC request. The router has checked its signature and its grant. */
    handle(body: unknown, version?: string): unknown {
      const call = envelope.safeParse(body);
      const rpcId = call.success ? call.data.id : null;
      const error = (code: number, message: string) => ({
        jsonrpc: '2.0',
        id: rpcId,
        error: { code, message },
      });
      if (!call.success) return error(-32600, 'Invalid request');
      if (version !== undefined && version !== '1.0')
        return error(-32009, 'Only A2A 1.0 is supported');
      prune();
      const { method, params } = call.data;
      if (method === 'SendMessage') {
        const parsed = sendParams.safeParse(params);
        if (!parsed.success) return error(-32602, 'Invalid params');
        if (parsed.data.message.metadata.kind !== 'ask')
          return error(-32004, 'This agent answers questions only and takes no tasks.');
        return { jsonrpc: '2.0', id: rpcId, result: { task: send(parsed.data) } };
      }
      if (method === 'GetTask') {
        const parsed = getParams.safeParse(params);
        if (!parsed.success) return error(-32602, 'Invalid params');
        const found = tasks.get(parsed.data.id);
        if (!found) return error(-32001, 'Task not found');
        return { jsonrpc: '2.0', id: rpcId, result: found.task };
      }
      return error(-32601, 'Method not found');
    },
  };
}

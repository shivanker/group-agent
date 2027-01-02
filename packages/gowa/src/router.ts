import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { AdapterUnavailable } from '../../../src/shared/adapter.ts';
import {
  agentPeer,
  callAnswer,
  type AgentPeer,
  type AgentRequest,
  type CallAnswer,
} from '../../../src/shared/agents.ts';
import type { ApiAnswer } from '../../../src/shared/permit.ts';
import { readBytes } from '../../../src/shared/rpc.ts';

// The calls that the router adds to GOWA's for the agents of one account: a voice call with the
// person who sent a message, and A2A requests to another agent. Same port and basic auth as GOWA.

type Reply = { status: number; body: unknown };

export function routerClient(options: { port: number; auth: string }) {
  function call(method: 'GET' | 'POST', path: string, timeoutMs: number, value?: unknown) {
    const body = value === undefined ? undefined : Buffer.from(JSON.stringify(value));
    return new Promise<Reply>((resolve, reject) => {
      const req = request(
        {
          hostname: '127.0.0.1',
          port: options.port,
          auth: options.auth,
          agent: false,
          method,
          path,
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            ...(path.startsWith('/a2a/') && { 'A2A-Version': '1.0' }),
            ...(body && { 'Content-Type': 'application/json', 'Content-Length': body.length }),
          },
        },
        async (res) => {
          try {
            const bytes = await readBytes(res, 1024 * 1024);
            let parsed: unknown = bytes.toString();
            try {
              parsed = JSON.parse(parsed as string);
            } catch {
              // A refusal can come as plain text.
            }
            resolve({ status: res.statusCode ?? 502, body: parsed });
          } catch {
            res.destroy();
            reject(new Error('Invalid router response'));
          }
        },
      );
      req.on('error', reject);
      req.end(body);
    });
  }

  return {
    /** The router answers within 10 seconds, once the voice service has taken the call. */
    async callMe(messageId: string, chat: string, reason: string): Promise<CallAnswer> {
      try {
        const reply = await call('POST', '/agent/call', 15_000, {
          message_id: messageId,
          chat,
          reason,
        });
        const answer = z.object(callAnswer.shape).safeParse(reply.body);
        if (reply.status === 200 && answer.success) return answer.data;
      } catch {
        // Told as the voice service being down: no call was placed that the agent knows of.
      }
      return { status: 'refused', why: 'voice_down' };
    },
    async peers(): Promise<AgentPeer[]> {
      const reply = await call('GET', '/agent/peers', 10_000);
      const peers = z.array(z.object(agentPeer.shape)).safeParse(reply.body);
      if (reply.status !== 200 || !peers.success) throw new AdapterUnavailable();
      return peers.data;
    },
    async a2a(to: string, method: 'SendMessage' | 'GetTask', params: unknown, timeoutMs: number) {
      return call('POST', '/a2a/' + to, timeoutMs, { jsonrpc: '2.0', id: 1, method, params });
    },
  };
}

const states: Record<string, string> = {
  TASK_STATE_SUBMITTED: 'running',
  TASK_STATE_WORKING: 'running',
  TASK_STATE_COMPLETED: 'succeeded',
  TASK_STATE_INPUT_REQUIRED: 'needs_owner',
  TASK_STATE_FAILED: 'failed',
  TASK_STATE_CANCELED: 'cancelled',
  TASK_STATE_REJECTED: 'refused',
};
const part = z.object({ text: z.string() });
const task = z.object({
  id: z.string().min(1).max(512),
  status: z.object({
    state: z.string(),
    message: z.object({ parts: z.array(part) }).optional(),
  }),
  artifacts: z.array(z.object({ parts: z.array(part) })).optional(),
});
const rpcReply = z.union([
  z.object({ result: z.unknown() }),
  z.object({ error: z.object({ code: z.number(), message: z.string().optional() }) }),
]);
const words = (parts: { text: string }[] | undefined) => parts?.map((p) => p.text).join('\n') ?? '';
const reason = (body: unknown) => (typeof body === 'string' ? body.trim().slice(0, 500) : '');

/**
 * Maps the router's answer to an A2A call onto the states of a tool-permit request, which the
 * core already keeps and checks. Throws when it says nothing about the task: the router or the
 * other agent could not be reached.
 */
export function answerOf(reply: Reply, agent: string, id?: string): ApiAnswer {
  if (reply.status === 403 || reply.status === 429)
    return {
      ...(id && { id }),
      status: 'refused',
      text:
        reason(reply.body) ||
        (reply.status === 429
          ? `Too many requests to ${agent} this hour.`
          : `Not allowed to reach ${agent}.`),
    };
  const parsed = rpcReply.safeParse(reply.body);
  if (reply.status !== 200 || !parsed.success) throw new AdapterUnavailable();
  if ('error' in parsed.data) {
    const { code, message } = parsed.data.error;
    return {
      ...(id && { id }),
      status: code === -32001 ? 'unknown' : 'refused',
      text: message?.slice(0, 500) ?? '',
    };
  }
  // SendMessage answers {task}, GetTask the task itself.
  const result = parsed.data.result as { task?: unknown } | undefined;
  const found = task.safeParse(result && 'task' in result ? result.task : result);
  if (!found.success) throw new AdapterUnavailable();
  const { status, artifacts } = found.data;
  return {
    id: id ?? found.data.id,
    status: states[status.state] ?? 'unknown',
    text: artifacts?.length ? words(artifacts[0]!.parts) : words(status.message?.parts),
  };
}

/** Asks and hand-offs to other agents, as the core sees them. */
export function agents(
  router: ReturnType<typeof routerClient>,
  // The router waits up to 60 seconds for a target to take a message: the relay may first have
  // to start a thread.
  timing = { pollMs: 2_000, holdMs: 45_000, cacheMs: 60_000, sendMs: 65_000, checkMs: 15_000 },
) {
  let cached: { peers: AgentPeer[]; until: number } | undefined;
  let stopped = false;
  const check = async (agent: string, id: string, timeoutMs = timing.checkMs) =>
    answerOf(await router.a2a(agent, 'GetTask', { id }, timeoutMs), agent, id);
  return {
    async peers() {
      if (cached && Date.now() < cached.until) return cached.peers;
      const peers = await router.peers().catch(() => {
        throw new AdapterUnavailable();
      });
      cached = { peers, until: Date.now() + timing.cacheMs };
      return peers;
    },
    /** Sends it, then holds while the other agent works, as tool-permit holds a request. */
    async request({ agent, kind, text, fresh }: AgentRequest) {
      const message = {
        messageId: randomUUID(),
        role: 'ROLE_USER',
        parts: [{ text }],
        metadata: { kind, fresh: fresh ?? false },
      };
      const sent = await router
        .a2a(
          agent,
          'SendMessage',
          { message, configuration: { returnImmediately: true } },
          timing.sendMs,
        )
        .catch(() => {
          throw new AdapterUnavailable();
        });
      let answer = answerOf(sent, agent);
      // Every look ends within the hold.
      const until = Date.now() + timing.holdMs;
      while (answer.id && answer.status === 'running' && !stopped) {
        const left = until - Date.now() - timing.pollMs;
        if (left <= 0) break;
        await sleep(timing.pollMs);
        if (stopped) break;
        // A failed look says nothing new. The core asks again later.
        answer = await check(agent, answer.id, Math.min(left, timing.checkMs)).catch(() => answer);
      }
      return answer;
    },
    check: (agent: string, id: string) =>
      check(agent, id).catch((error) => {
        throw error instanceof AdapterUnavailable ? error : new AdapterUnavailable();
      }),
    /** Ends every hold at its next look, so that the adapter can stop. */
    stop() {
      stopped = true;
    },
  };
}

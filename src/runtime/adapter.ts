import { z } from 'zod';
import {
  AdapterUnavailable,
  AmbiguousSend,
  InvalidCapability,
  maxOutgoing,
  Throttled,
  TooLarge,
  type Adapter,
} from '../shared/adapter.ts';
import { agentPeer, agentRequest, callAnswer } from '../shared/agents.ts';
import { eventSchema, handle, id, type ChatEvent } from '../shared/event.ts';
import { traceId } from '../shared/gateway.ts';
import { apiAnswer } from '../shared/permit.ts';
import { postFromEvent } from '../shared/provenance.ts';
import { callLocal, rpcServer, RpcError, type Endpoint } from '../shared/rpc.ts';

// 56 MiB is what the core's scratch space takes.
const mediaMiB = z.coerce.number().int().min(1).max(56);
/** Reads MAX_MEDIA_MB, which the core and the adapter must agree on. */
export function mediaLimit(setting?: string) {
  return mediaMiB.parse(setting || 32) * 1024 * 1024;
}

export function adapterClient(endpoint: Endpoint, maxMediaBytes = mediaLimit()): Adapter {
  return {
    async prepareReply(handle) {
      await callLocal(endpoint, '/v1/prepare-reply', { handle }, { timeoutMs: 5000 });
    },
    async media(handle) {
      const result = await callLocal(
        endpoint,
        '/v1/media',
        { handle },
        { binary: true, limit: maxMediaBytes },
      );
      if (!Buffer.isBuffer(result)) throw new RpcError(502);
      return result;
    },
    async reply(handle, text, trace) {
      await callLocal(endpoint, '/v1/reply', { handle, text, trace });
    },
    async post(text, trace, quotedId, scheduled) {
      await callLocal(endpoint, '/v1/scheduled-post', { text, trace, quotedId, scheduled });
    },
    async react(handle, on) {
      await callLocal(endpoint, '/v1/react', { handle, on }, { timeoutMs: 5000 }).catch(() => {});
    },
    // The router answers a call request within 10 seconds.
    async callMe(messageId, reason, trace) {
      const body = { messageId, reason, trace };
      return callAnswer.parse(
        await callLocal(endpoint, '/v1/call-me', body, { timeoutMs: 20_000 }),
      );
    },
    async agentPeers(trace) {
      const peers = await callLocal(endpoint, '/v1/agent-peers', { trace }, { timeoutMs: 20_000 });
      return z.array(agentPeer).parse(peers);
    },
    // Holds for up to 45 seconds while the other agent works.
    async agentRequest(request) {
      return apiAnswer.parse(await callLocal(endpoint, '/v1/agent-request', request));
    },
    async agentCheck(agent, id, trace) {
      const body = { agent, id, trace };
      return apiAnswer.parse(
        await callLocal(endpoint, '/v1/agent-check', body, { timeoutMs: 30_000 }),
      );
    },
  };
}

/** A task ID as the router wraps it for the agent that started the task. */
export const taskId = z.string().regex(/^[A-Za-z0-9._-]{1,512}$/);

export function delivery(groupId: string, core: Endpoint, gate: Endpoint) {
  return async (input: ChatEvent) => {
    const event = eventSchema.parse(input);
    if (event.groupId !== groupId || event.origin === 'import') throw new RpcError(403);
    // Grant before enqueueing so even the fastest worker sees the source. If
    // either step fails, the durable adapter outbox repeats both idempotently.
    await callLocal(gate, '/v1/post', postFromEvent(event));
    await callLocal(core, '/v1/events', event);
  };
}

export function adapterServer(
  adapter: Adapter & {
    connected?: () => boolean;
    status?: () => { mode: 'intake' | 'live'; pending: number };
    formatReply?: (text: string) => string;
  },
  token: string,
  gate: Endpoint,
) {
  const handleOnly = z.strictObject({ handle });
  async function invoke<T>(run: () => Promise<T>) {
    try {
      return await run();
    } catch (error) {
      if (error instanceof InvalidCapability) throw new RpcError(410);
      if (error instanceof AmbiguousSend) throw new RpcError(409);
      if (error instanceof AdapterUnavailable) throw new RpcError(503);
      if (error instanceof Throttled) throw new RpcError(429);
      if (error instanceof TooLarge) throw new RpcError(413);
      throw error;
    }
  }
  const outgoing = z.string().trim().min(1).max(maxOutgoing);
  // Every link in outgoing text must pass the gate, or the text is replaced.
  async function checked(input: string, trace: string) {
    if (adapter.connected && !adapter.connected()) throw new RpcError(503);
    const text = adapter.formatReply?.(input) ?? input;
    try {
      await callLocal(gate, '/v1/check-reply', { text, trace });
      return text;
    } catch (error) {
      if (!(error instanceof RpcError) || ![403, 502].includes(error.status)) throw error;
      return 'I couldn’t verify a link in my answer, so I’ve withheld it.';
    }
  }
  return rpcServer({
    '/v1/health': {
      token,
      run: () => ({ ready: adapter.connected?.() ?? true, ...adapter.status?.() }),
    },
    '/v1/media': {
      token,
      run: (body) => {
        const parsed = handleOnly.safeParse(body);
        if (!parsed.success) throw new RpcError(400);
        return invoke(() => adapter.media(parsed.data.handle));
      },
    },
    '/v1/prepare-reply': {
      token,
      run: async (body) => {
        const parsed = handleOnly.safeParse(body);
        if (!parsed.success) throw new RpcError(400);
        if (adapter.prepareReply) await invoke(() => adapter.prepareReply!(parsed.data.handle));
        if (adapter.connected && !adapter.connected()) throw new RpcError(503);
      },
    },
    '/v1/reply': {
      token,
      run: async (body) => {
        const parsed = z.strictObject({ handle, text: outgoing, trace: traceId }).safeParse(body);
        if (!parsed.success) throw new RpcError(400);
        const { handle: target, trace } = parsed.data;
        const text = await checked(parsed.data.text, trace);
        await invoke(() => adapter.reply(target, text, trace));
      },
    },
    // No route at all unless the transport offers it.
    ...(adapter.post && {
      '/v1/scheduled-post': {
        token,
        run: async (body: unknown) => {
          const parsed = z
            .strictObject({
              text: outgoing,
              trace: traceId,
              quotedId: id.optional(),
              scheduled: z.boolean().optional(),
            })
            .safeParse(body);
          if (!parsed.success) throw new RpcError(400);
          const { trace, quotedId, scheduled } = parsed.data;
          const text = await checked(parsed.data.text, trace);
          await invoke(() => adapter.post!(text, trace, quotedId, scheduled));
        },
      },
    }),
    ...(adapter.react && {
      '/v1/react': {
        token,
        run: async (body: unknown) => {
          const parsed = z.strictObject({ handle, on: z.boolean() }).safeParse(body);
          if (!parsed.success) throw new RpcError(400);
          await adapter.react!(parsed.data.handle, parsed.data.on);
        },
      },
    }),
    ...(adapter.callMe && {
      '/v1/call-me': {
        token,
        run: (body: unknown) => {
          const parsed = z
            .strictObject({
              messageId: id,
              reason: z.string().trim().min(1).max(300),
              trace: traceId,
            })
            .safeParse(body);
          if (!parsed.success) throw new RpcError(400);
          const { messageId, reason, trace } = parsed.data;
          return invoke(() => adapter.callMe!(messageId, reason, trace));
        },
      },
    }),
    ...(adapter.agentPeers && {
      '/v1/agent-peers': {
        token,
        run: (body: unknown) => {
          const parsed = z.strictObject({ trace: traceId }).safeParse(body);
          if (!parsed.success) throw new RpcError(400);
          return invoke(() => adapter.agentPeers!(parsed.data.trace));
        },
      },
    }),
    ...(adapter.agentRequest && {
      '/v1/agent-request': {
        token,
        run: (body: unknown) => {
          const parsed = agentRequest.extend({ trace: traceId }).safeParse(body);
          if (!parsed.success) throw new RpcError(400);
          return invoke(() => adapter.agentRequest!(parsed.data));
        },
      },
    }),
    ...(adapter.agentCheck && {
      '/v1/agent-check': {
        token,
        run: (body: unknown) => {
          const parsed = z
            .strictObject({ agent: agentRequest.shape.agent, id: taskId, trace: traceId })
            .safeParse(body);
          if (!parsed.success) throw new RpcError(400);
          const { agent, id: task, trace } = parsed.data;
          return invoke(() => adapter.agentCheck!(agent, task, trace));
        },
      },
    }),
  });
}

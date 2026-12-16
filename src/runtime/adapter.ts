import { z } from 'zod';
import {
  AdapterUnavailable,
  AmbiguousSend,
  InvalidCapability,
  type Adapter,
} from '../shared/adapter.ts';
import { eventSchema, handle, type ChatEvent } from '../shared/event.ts';
import { traceId } from '../shared/gateway.ts';
import { postFromEvent } from '../shared/provenance.ts';
import { callLocal, rpcServer, RpcError, type Endpoint } from '../shared/rpc.ts';

export function adapterClient(endpoint: Endpoint): Adapter {
  return {
    async prepareReply(handle) {
      await callLocal(endpoint, '/v1/prepare-reply', { handle }, { timeoutMs: 5000 });
    },
    async media(handle) {
      const result = await callLocal(
        endpoint,
        '/v1/media',
        { handle },
        { binary: true, limit: 32 * 1024 * 1024 },
      );
      if (!Buffer.isBuffer(result)) throw new RpcError(502);
      return result;
    },
    async reply(handle, text, trace) {
      await callLocal(endpoint, '/v1/reply', { handle, text, trace });
    },
  };
}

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
      throw error;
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
        const parsed = z
          .strictObject({ handle, text: z.string().trim().min(1).max(8000), trace: traceId })
          .safeParse(body);
        if (!parsed.success) throw new RpcError(400);
        const { handle: target, trace } = parsed.data;
        if (adapter.connected && !adapter.connected()) throw new RpcError(503);
        let text = adapter.formatReply?.(parsed.data.text) ?? parsed.data.text;
        try {
          await callLocal(gate, '/v1/check-reply', { text, trace });
        } catch (error) {
          if (!(error instanceof RpcError) || ![403, 502].includes(error.status)) throw error;
          text = 'I couldn’t verify a link in my answer, so I’ve withheld it.';
        }
        await invoke(() => adapter.reply(target, text, trace));
      },
    },
  });
}

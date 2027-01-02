import { createHash, createHmac } from 'node:crypto';
import { z } from 'zod';
import { agentRequest } from '../shared/agents.ts';
import { eventSchema, type ChatEvent } from '../shared/event.ts';
import { traceId } from '../shared/gateway.ts';
import type { ModelClient } from '../shared/models.ts';
import { rpcServer, RpcError } from '../shared/rpc.ts';
import { maxImportMedia } from './backfill.ts';
import { importHandle, type Spool } from './media/spool.ts';
import type { Memory } from './memory/index.ts';
import { screen } from './redact.ts';
import type { Brief } from './voice.ts';

export const batch = z.strictObject({
  commit: z.boolean(),
  includeOverlaps: z.boolean(),
  events: z.array(eventSchema).min(1).max(100),
});

const upload = z.strictObject({
  handle: z.string().regex(importHandle),
  data: z
    .string()
    .min(1)
    .max(Math.ceil(maxImportMedia / 3) * 4),
});
const nameLinks = z.strictObject({
  links: z
    .array(
      z.strictObject({
        timestamp: eventSchema.shape.timestamp,
        text: eventSchema.shape.text,
        name: z.string().trim().min(1).max(80),
      }),
    )
    .min(1)
    .max(100),
});

const retry = z.strictObject({
  commit: z.boolean(),
  kind: z.enum(['attachment', 'links', 'embed', 'consolidate', 'memory']).optional(),
});

const build = z.strictObject({ commit: z.boolean() });

/** Another agent's question, as the adapter passes it on from the router. */
const askedBody = z.strictObject({
  from: agentRequest.shape.agent,
  question: agentRequest.shape.text,
  trace: traceId,
});
const briefBody = z.strictObject({ reason: z.string().max(1000).nullable() });

/** What the core answers for a call or another agent. Each is absent unless switched on. */
export type Voiced = {
  /** Answers another agent's question, writing nothing. ANSWER_AGENTS. */
  ask?: (from: string, question: string, trace: string) => Promise<{ text: string }>;
  /** What the voice on a call starts from. CALLS. */
  brief?: (reason: string | null) => Brief;
};

export function coreServer(
  memory: Memory,
  groupId: string,
  eventToken: string,
  importToken: string,
  memberKey: string,
  operatorToken?: string,
  // Without a gate nothing is screened for credentials. Without a spool, imports are text only.
  options: {
    gate?: (trace: string) => Pick<ModelClient, 'complete'>;
    spool?: Spool;
  } & Voiced = {},
) {
  const { gate, spool, ask, brief } = options;
  if (operatorToken && (operatorToken === eventToken || operatorToken === importToken))
    throw new Error('Operator access requires a separate token');
  // Key member labels per installation, including import pseudonyms. Keep the
  // original phone and linked-device addresses out of stored metadata.
  const alias = (id: string) =>
    createHmac('sha256', memberKey)
      .update(JSON.stringify([groupId, id]))
      .digest('hex')
      .slice(0, 32);
  const ingest = (event: ChatEvent) =>
    memory.ingest({
      ...event,
      senderId: alias(event.senderId),
      mentions: event.mentions.map(alias),
    });
  // Redact before the first write. A duplicate delivery is not screened again.
  async function screened(event: ChatEvent): Promise<ChatEvent> {
    if (!gate || !event.text || memory.seen(event.eventId)) return event;
    const trace = createHash('sha256').update(event.eventId).digest('hex').slice(0, 32);
    return { ...event, text: await screen(event.text, gate(trace)) };
  }
  return rpcServer({
    ...(operatorToken && {
      '/v1/jobs': {
        token: operatorToken,
        limit: 1024,
        run: (body: unknown) => {
          if (body !== null) throw new RpcError(400);
          return memory.jobs();
        },
      },
      '/v1/retry-failed': {
        token: operatorToken,
        limit: 1024,
        run: (body: unknown) => {
          const parsed = retry.safeParse(body);
          if (!parsed.success) throw new RpcError(400);
          return memory.retryFailed(parsed.data);
        },
      },
      '/v1/build-memory': {
        token: operatorToken,
        limit: 1024,
        run: (body: unknown) => {
          const parsed = build.safeParse(body);
          if (!parsed.success) throw new RpcError(400);
          return memory.buildPages(parsed.data.commit);
        },
      },
    }),
    // The adapter alone holds the core's token, and it passes these on only when switched on.
    ...(ask && {
      '/v1/ask': {
        token: eventToken,
        limit: 128 * 1024,
        run: (body: unknown) => {
          const parsed = askedBody.safeParse(body);
          if (!parsed.success) throw new RpcError(400);
          return ask(parsed.data.from, parsed.data.question, parsed.data.trace);
        },
      },
    }),
    ...(brief && {
      '/v1/voice-brief': {
        token: eventToken,
        limit: 8 * 1024,
        run: (body: unknown) => {
          const parsed = briefBody.safeParse(body);
          if (!parsed.success) throw new RpcError(400);
          return brief(parsed.data.reason);
        },
      },
    }),
    '/v1/events': {
      token: eventToken,
      limit: 1024 * 1024,
      run: async (body) => {
        const parsed = eventSchema.safeParse(body);
        if (!parsed.success) throw new RpcError(400);
        const event = parsed.data;
        if (event.groupId !== groupId || event.origin === 'import' || event.senderName)
          throw new RpcError(403);
        return { accepted: ingest(await screened(event)) };
      },
    },
    '/v1/import': {
      token: importToken,
      limit: 2 * 1024 * 1024,
      run: async (body) => {
        const parsed = batch.safeParse(body);
        if (!parsed.success) throw new RpcError(400);
        const { events, commit, includeOverlaps } = parsed.data;
        if (
          events.some(
            (e) =>
              e.groupId !== groupId ||
              e.kind !== 'message' ||
              e.origin !== 'import' ||
              e.replyHandle ||
              (e.attachments.length && !spool) ||
              e.attachments.some((a, i) => a.handle !== e.messageId + '-' + i) ||
              e.mentions.length ||
              e.mentionsSelf ||
              e.quotesSelf ||
              !/^wa-import-[0-9a-f]{32}$/.test(e.messageId) ||
              e.eventId !== e.messageId + '-message',
          )
        )
          throw new RpcError(403);
        const statuses = events.map((event) => {
          if (memory.seen(event.eventId)) return 'duplicate';
          return memory.overlaps(event.timestamp, event.text) ? 'overlap' : 'new';
        });
        const writes = events.filter(
          (_, i) =>
            commit && (statuses[i] === 'new' || (statuses[i] === 'overlap' && includeOverlaps)),
        );
        // Media is uploaded before the message that refers to it.
        if (writes.some((e) => e.attachments.some((a) => !spool!.has(a.handle))))
          throw new RpcError(409);
        // Screen a few at a time, then write in file order.
        const ready: ChatEvent[] = [];
        for (let i = 0; i < writes.length; i += 6)
          ready.push(...(await Promise.all(writes.slice(i, i + 6).map(screened))));
        for (const event of ready) ingest(event);
        return statuses;
      },
    },
    '/v1/import-media': {
      token: importToken,
      limit: Math.ceil(maxImportMedia / 3) * 4 + 1024,
      run: (body) => {
        const parsed = upload.safeParse(body);
        if (!parsed.success || !spool) throw new RpcError(400);
        const data = Buffer.from(parsed.data.data, 'base64');
        if (!data.length || data.length > maxImportMedia) throw new RpcError(400);
        spool.put(parsed.data.handle, data);
      },
    },
    // An imported message that repeats a live one shows which live sender has which name.
    '/v1/import-names': {
      token: importToken,
      limit: 2 * 1024 * 1024,
      run: (body) => {
        const parsed = nameLinks.safeParse(body);
        if (!parsed.success) throw new RpcError(400);
        let linked = 0;
        for (const { timestamp, text, name } of parsed.data.links) {
          const senders = new Set(memory.overlapping(timestamp, text));
          // The importer has checked that only one person in the export wrote this text then.
          if (senders.size !== 1 || text.trim().length < 2) continue;
          memory.setName([...senders][0]!, name);
          linked++;
        }
        return { linked };
      },
    },
  });
}

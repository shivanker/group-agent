import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { eventSchema, type ChatEvent } from '../shared/event.ts';
import { rpcServer, RpcError } from '../shared/rpc.ts';
import type { Memory } from './memory/index.ts';

export const batch = z.strictObject({
  commit: z.boolean(),
  includeOverlaps: z.boolean(),
  events: z.array(eventSchema).min(1).max(100),
});

export function coreServer(
  memory: Memory,
  groupId: string,
  eventToken: string,
  importToken: string,
  memberKey: string,
) {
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
  return rpcServer({
    '/v1/events': {
      token: eventToken,
      limit: 1024 * 1024,
      run: (body) => {
        const parsed = eventSchema.safeParse(body);
        if (!parsed.success) throw new RpcError(400);
        const event = parsed.data;
        if (event.groupId !== groupId || event.origin === 'import') throw new RpcError(403);
        return { accepted: ingest(event) };
      },
    },
    '/v1/import': {
      token: importToken,
      limit: 2 * 1024 * 1024,
      run: (body) => {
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
              e.attachments.length ||
              e.mentions.length ||
              e.mentionsSelf ||
              !/^wa-import-[0-9a-f]{32}$/.test(e.messageId) ||
              e.eventId !== e.messageId + '-message',
          )
        )
          throw new RpcError(403);
        return events.map((event) => {
          if (memory.seen(event.eventId)) return 'duplicate';
          const overlap = memory.overlaps(event.timestamp, event.text);
          if (commit && (!overlap || includeOverlaps)) ingest(event);
          return overlap ? 'overlap' : 'new';
        });
      },
    },
  });
}

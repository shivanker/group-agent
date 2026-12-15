import { z } from 'zod';
import { eventSchema, type ChatEvent } from './event.ts';
import { postedUrls } from './links.ts';

// The admission side sees evidence from the adapter or explicit import only.
// In particular a model's generated text is never a source of new grants.
export const postSchema = eventSchema
  .pick({
    groupId: true,
    messageId: true,
    eventId: true,
    timestamp: true,
    kind: true,
    origin: true,
  })
  .extend({ urls: z.array(z.string().max(4096)).max(16) });
export type Post = z.infer<typeof postSchema>;
export function postFromEvent(event: ChatEvent): Post {
  const { groupId, messageId, eventId, timestamp, kind, origin } = event;
  return {
    groupId,
    messageId,
    eventId,
    timestamp,
    kind,
    origin,
    urls: event.fromMe || kind === 'delete' ? [] : postedUrls(event.text),
  };
}

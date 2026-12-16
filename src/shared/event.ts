import { z } from 'zod';

export const id = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\s\p{C}]+$/u);
export const handle = z.string().regex(/^[A-Za-z0-9_-]{24,128}$/);

export const attachmentSchema = z.strictObject({
  handle,
  kind: z.enum(['audio', 'image', 'pdf', 'video']),
  mime: z
    .string()
    .max(120)
    .regex(/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/),
});

export const eventSchema = z.strictObject({
  eventId: id,
  groupId: id,
  messageId: id,
  senderId: id,
  /** Only an import the operator ran with --names sets this. The core stores it apart from the message. */
  senderName: z.string().trim().min(1).max(80).optional(),
  timestamp: z.number().int().nonnegative(), // Unix milliseconds, including edit time
  kind: z.enum(['message', 'edit', 'delete']),
  origin: z.enum(['live', 'history', 'import']),
  fromMe: z.boolean(),
  forwarded: z.boolean(),
  text: z.string().max(65536),
  mentions: z.array(id).max(2048),
  mentionsSelf: z.boolean(),
  quotedId: id.optional(),
  attachments: z.array(attachmentSchema).max(16),
  replyHandle: handle.optional(),
});

export type Attachment = z.infer<typeof attachmentSchema>;
export type ChatEvent = z.infer<typeof eventSchema>;

export function isDirectTag(event: ChatEvent): boolean {
  return (
    event.kind === 'message' &&
    event.origin === 'live' &&
    !event.fromMe &&
    !event.forwarded &&
    event.mentionsSelf &&
    event.mentions.length > 0
  );
}

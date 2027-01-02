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

/** A group's JID, the chat that an instance serves by default. */
export const groupChat = /^\d+(?:-\d+)?@g\.us$/;
/** A direct chat, named by the other person's phone JID. */
export const directChat = /^\d+@s\.whatsapp\.net$/;
/** What an instance's chat can be. The setting keeps its name, GROUP_ID, for both. */
export const chatId = z
  .string()
  .max(256)
  .refine((chat) => groupChat.test(chat) || directChat.test(chat));
export const isDirectChat = (chat: string) => directChat.test(chat);

export const eventSchema = z.strictObject({
  eventId: id,
  /** The chat, which is a group or, for a direct chat, the other person. */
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
  /** The adapter sets this when quotedId is a reply that it sent itself. */
  quotesSelf: z.boolean().optional(),
  attachments: z.array(attachmentSchema).max(16),
  replyHandle: handle.optional(),
  /** Only the adapter sets this, for a line or a question spoken on a voice call. */
  voice: z.literal(true).optional(),
});

export type Attachment = z.infer<typeof attachmentSchema>;
export type ChatEvent = z.infer<typeof eventSchema>;

// In a direct chat every message of the other person is meant for the agent, tag or not, and
// so is one they forward to it. In a group a forwarded tag was someone else's.
export function isDirectTag(event: ChatEvent): boolean {
  return (
    event.kind === 'message' &&
    event.origin === 'live' &&
    !event.fromMe &&
    (isDirectChat(event.groupId) ||
      (!event.forwarded && event.mentionsSelf && event.mentions.length > 0))
  );
}

// A member's live reply to one of the agent's own messages, without a tag. It gets a reply
// handle like a tag does, but the core first asks the quick model whether to answer.
export function isReplyToSelf(event: ChatEvent): boolean {
  return (
    event.kind === 'message' &&
    event.origin === 'live' &&
    !event.fromMe &&
    !event.forwarded &&
    !!event.quotesSelf &&
    !!event.quotedId
  );
}

export function isAddressed(event: ChatEvent): boolean {
  return isDirectTag(event) || isReplyToSelf(event);
}

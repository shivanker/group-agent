import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  attachmentSchema,
  chatId,
  eventSchema,
  id,
  isAddressed,
  isDirectChat,
  type Attachment,
  type ChatEvent,
} from '../../../src/shared/event.ts';
import { user, type Incoming } from '../../../src/transport/queue.ts';

export type MediaRef = { path: string; sha256: string };
type Scope = { groupId: string; deviceId: string; self: string; lid?: string };
type Fields = Record<string, unknown>;

const object = (value: unknown): value is Fields =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const jid = (value: unknown) => (typeof value === 'string' ? user(value) : undefined);
const handle = () => randomBytes(32).toString('base64url');
const timestampSchema = z.iso.datetime({ offset: true });
const digest = z.hash('sha256', { enc: 'base64' });
const mediaKinds = {
  audio: 'audio',
  image: 'image',
  document: 'pdf',
  video: 'video',
  video_note: 'video',
} as const;
// GoWA also synthesizes body text from votes, business cards and button IDs.
const summaries = [
  'poll',
  'template',
  'interactive',
  'buttons',
  'list',
  'product',
  'order',
  'selection',
  'interactive_reply',
];

function content(p: Fields): { text: string; media?: MediaRef; attachment?: Attachment } {
  const text = typeof p.body === 'string' ? p.body : '';
  for (const [field, kind] of Object.entries(mediaKinds)) {
    const file = p[field];
    if (file === undefined) continue;
    const caption = object(file) && typeof file.caption === 'string' ? file.caption : '';
    const body = { text: text || caption };
    const raw = object(file) ? file.path : file;
    // GoWA sanitizes the filename and writes directly under statics/media.
    const path =
      typeof raw === 'string' &&
      /^statics\/media\/([\p{L}\p{N}_-][\p{L}\p{M}\p{N}._-]{0,254})$/u.exec(raw)?.[1];
    const info = p.media_info;
    if (!path || !object(info) || typeof info.mime_type !== 'string') return body;
    const mime = info.mime_type.split(';')[0]!.trim().toLowerCase();
    const sha256 = digest.safeParse(info.file_sha256).data;
    if (
      !sha256 ||
      Buffer.from(sha256, 'base64').toString('base64') !== sha256 ||
      !attachmentSchema.shape.mime.safeParse(mime).success ||
      !(kind === 'pdf' ? mime === 'application/pdf' : mime.startsWith(kind + '/'))
    )
      return body;
    return { ...body, media: { path, sha256 }, attachment: { kind, mime, handle: handle() } };
  }
  return { text };
}

function mentioned(p: Fields) {
  const result = new Set<string>();
  for (const field of [p.mentions, p.mentioned_jids, p.mentions_lid]) {
    if (!Array.isArray(field)) continue;
    for (const raw of field) {
      const value = jid(raw);
      if (value) result.add(value);
    }
  }
  return [...result];
}

function target(
  event: unknown,
  p: Fields,
  chats: unknown[],
): [ChatEvent['kind'], unknown] | undefined {
  switch (event) {
    case 'message':
      if (summaries.some((field) => field in p)) return;
      return ['message', p.id];
    case 'message.edited':
      return ['edit', p.original_message_id];
    case 'message.revoked':
      if (p.revoked_chat !== undefined && !chats.includes(p.revoked_chat)) return;
      return ['delete', p.revoked_message_id];
    case 'message.deleted':
      return ['delete', p.deleted_message_id];
  }
}

// The caller verifies the webhook signature before parsing and enforces freshness.
export function normalize(
  input: unknown,
  scope: Scope,
  /** Whether the adapter itself sent the message with this ID. */
  sent: (messageId: string) => boolean = () => false,
): Incoming<MediaRef> | undefined {
  const { groupId, deviceId, self } = scope;
  const lid = user(scope.lid);
  if (
    !object(input) ||
    input.device_id !== self ||
    !/^\d+@s\.whatsapp\.net$/.test(self) ||
    (input.session_id !== undefined && input.session_id !== deviceId)
  )
    return;
  const p = input.payload;
  // A direct chat is named by the other person. One with the account itself is never served.
  if (!object(p) || p.chat_id !== groupId || !chatId.safeParse(groupId).success) return;
  if (groupId === self) return;
  const direct = isDirectChat(groupId);
  // GOWA copies a revoke's target chat from the stanza unresolved. In a direct chat the sender
  // names it as they see it: the agent's account, or the other person by number or LID.
  const chats = [p.chat_id, ...(direct ? [p.chat_lid, self, lid].filter(Boolean) : [])];
  const action = target(input.event, p, chats);
  const time = timestampSchema.safeParse(p.timestamp).data;
  if (!action || !time) return;
  const [kind, messageId] = action;
  if (!id.safeParse(messageId).success) return;
  const timestamp = Date.parse(time);
  if (
    kind !== 'delete' &&
    (p.view_once || p.expiration || p.ephemeral || p.after_read_duration || p.is_group_status)
  )
    return;
  const localDelete = input.event === 'message.deleted';
  const senderId = jid(p.from) ?? (localDelete ? 'unknown' : undefined);
  if (!senderId) return;
  const senderLid = jid(p.from_lid);
  const alternate = senderLid === senderId ? undefined : senderLid;
  if (
    p.from_lid !== undefined &&
    (!senderLid?.endsWith('@lid') || (alternate && senderId.endsWith('@lid')))
  )
    return;
  const mine = (value?: string) =>
    !!value && (value === self || (value.endsWith('@lid') && value === lid));
  const fromMe =
    mine(senderId) || mine(alternate) || (localDelete ? p.was_from_me : p.is_from_me) === true;
  // WhatsApp can put a bot's message in a direct chat. Only the person's LID stays unknown.
  if (direct && !fromMe && !localDelete && senderId !== groupId && !senderId.endsWith('@lid'))
    return;

  const body = kind === 'message' ? content(p) : undefined;
  const text = body?.text ?? (kind === 'edit' && typeof p.body === 'string' ? p.body : '');
  if (kind === 'message' && !text && !body?.media) return;
  const mentions = kind === 'message' ? mentioned(p) : [];
  const quotedId = kind === 'message' ? id.safeParse(p.replied_to_id).data : undefined;
  const forwarded = kind === 'message' && !!(p.forwarded || p.forwarding_score);
  // Match Baileys' revision tuple. GoWA only exposes replacement text on edits.
  const revision =
    kind === 'edit'
      ? [Math.floor(timestamp / 1000), text, null, mentions, quotedId, forwarded]
      : [];
  const eventId = createHash('sha256')
    .update(JSON.stringify([groupId, messageId, kind, ...revision]))
    .digest('hex');
  const parsed = eventSchema.safeParse({
    eventId,
    groupId,
    messageId,
    senderId,
    timestamp,
    kind,
    origin: 'live',
    fromMe,
    forwarded,
    text,
    mentions,
    mentionsSelf: mentions.some(mine),
    ...(quotedId ? { quotedId } : {}),
    ...(quotedId && sent(quotedId) ? { quotesSelf: true } : {}),
    attachments: body?.attachment ? [body.attachment] : [],
  });
  if (!parsed.success) return;
  const event = parsed.data;
  if (isAddressed(event) && p.is_from_me === false) event.replyHandle = handle();
  // GOWA omits the target author on revokes. Honor in-group deletions
  // including admin removals. Edits still require the original author, and so does a revoke
  // in a direct chat, which has no admins.
  const own = kind === 'edit' || (direct && input.event === 'message.revoked');
  return {
    event,
    media: body?.media,
    participant: senderId,
    alternate,
    targetAuthor: own ? senderId : undefined,
  };
}

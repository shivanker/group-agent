import { createHash, randomBytes } from 'node:crypto';
import {
  proto,
  WAMessageStubType,
  type Contact,
  type WAMessage,
  type WAMessageContent,
  type WAMessageKey,
} from 'baileys';
import {
  eventSchema,
  id,
  isDirectTag,
  type ChatEvent,
  type Attachment,
} from '../../../src/shared/event.ts';
import { mediaHost } from './gate.ts';

export type MediaRef = { kind: Attachment['kind']; directPath: string; key: string };
export type Incoming = {
  event: ChatEvent;
  media?: MediaRef;
  participant?: string;
  alternate?: string;
  targetAuthor?: string;
};
const handle = () => randomBytes(32).toString('base64url');

// Device numbers do not identify different users. Never compare the digits
// alone, because PN and LID are distinct namespaces.
export function user(jid?: string | null): string | undefined {
  const match = jid?.match(
    /^(\d+)(?:_\d+)?(?::\d+)?@(s\.whatsapp\.net|c\.us|hosted|hosted\.lid|lid)$/,
  );
  if (!match) return;
  return match[1] + (match[2]!.endsWith('lid') ? '@lid' : '@s.whatsapp.net');
}

function unwrap(message?: WAMessageContent | null) {
  // normalizeMessageContent would erase the distinction between edits,
  // statuses, view-once content and ordinary live messages.
  for (let i = 0; message && i < 5; i++) {
    // Do not convert disappearing messages into permanent group memory.
    if (message.ephemeralMessage) return;
    const wrapper = message.documentWithCaptionMessage;
    if (!wrapper) break;
    message = wrapper.message;
  }
  return message;
}

function content(message: WAMessageContent) {
  const file =
    message.imageMessage ?? message.audioMessage ?? message.videoMessage ?? message.documentMessage;
  const extended = message.extendedTextMessage;
  if (!file && !extended && message.conversation == null) return;
  if (extended?.viewOnce || (file && 'viewOnce' in file && file.viewOnce)) return;
  const context = file?.contextInfo ?? extended?.contextInfo;
  if (context?.isGroupStatus || context?.expiration) return;
  const text =
    (file && 'caption' in file ? file.caption : (extended?.text ?? message.conversation)) ?? '';
  if (!file) return { text, context };
  const mime = file.mimetype?.split(';')[0]?.trim().toLowerCase();
  const kind = message.imageMessage
    ? 'image'
    : message.audioMessage
      ? 'audio'
      : message.videoMessage
        ? 'video'
        : 'pdf';
  if (!mime || !(kind === 'pdf' ? mime === 'application/pdf' : mime.startsWith(kind + '/')))
    return { text, context };
  let directPath = file.directPath;
  if (!directPath && file.url && URL.canParse(file.url)) {
    const url = new URL(file.url);
    if (url.origin === 'https://' + mediaHost && !url.username && !url.password)
      directPath = url.pathname + url.search;
  }
  if (
    !directPath ||
    !/^\/(?!\/)[^\\\s#]+$/.test(directPath) ||
    directPath.length > 8192 ||
    file.mediaKey?.length !== 32
  )
    return { text, context };
  const media: MediaRef = { kind, directPath, key: Buffer.from(file.mediaKey).toString('base64') };
  return { text, context, media, mime };
}

const protocol = proto.Message.ProtocolMessage.Type;
export function normalize(
  groupId: string,
  me: Contact | undefined,
  frame: WAMessage,
  origin: 'live' | 'history',
): Incoming | undefined {
  const key = frame.key;
  if (
    key?.remoteJid !== groupId ||
    !me ||
    frame.isGroupStatus ||
    frame.statusKind ||
    key.isViewOnce ||
    frame.commentMetadata
  )
    return;
  const self = new Set(
    [user(me.id), user(me.lid), user(me.phoneNumber)].filter((x) => x !== undefined),
  );
  const primary = user(key.participant);
  if (key.participant && !primary) return;
  const senderId = primary ?? user(frame.participant) ?? (key.fromMe ? user(me.id) : undefined);
  const alternate = primary && user(key.participantAlt);
  const fromMe =
    !!key.fromMe || self.has(senderId ?? '') || self.has(user(key.participantAlt) ?? '');
  let message = unwrap(frame.message);
  let messageId = key.id;
  let timestamp = Number(frame.messageTimestamp) * 1000;
  let kind: ChatEvent['kind'] = 'message';
  let targetAuthor: string | undefined;
  if (frame.messageStubType === WAMessageStubType.REVOKE) kind = 'delete';
  else {
    if (message?.editedMessage) {
      kind = 'edit';
      message = unwrap(message.editedMessage.message);
    }
    const action = message?.protocolMessage;
    if (action) {
      if (action.key?.remoteJid && action.key.remoteJid !== groupId) return;
      if (!senderId) return;
      targetAuthor = action.key?.participant ? user(action.key.participant) : senderId;
      if (!targetAuthor) return;
      messageId = action.key?.id;
      if (action.type === protocol.REVOKE) kind = 'delete';
      else if (action.type === protocol.MESSAGE_EDIT) {
        kind = 'edit';
        message = unwrap(action.editedMessage);
        if (action.timestampMs) timestamp = Number(action.timestampMs);
      } else return;
    }
  }
  if (!messageId || (!senderId && kind !== 'delete')) return;
  if (kind === 'delete' && !timestamp) timestamp = Date.now();
  const body = kind !== 'delete' && message ? content(message) : undefined;
  if (kind === 'message' && !body?.text && !body?.media) return;
  const ctx = body?.context;
  const mentions = (ctx?.mentionedJid ?? []).map(user).filter((x) => x !== undefined);
  const quotedId =
    ctx?.stanzaId &&
    (!ctx.remoteJid || ctx.remoteJid === groupId) &&
    id.safeParse(ctx.stanzaId).success
      ? ctx.stanzaId
      : undefined;
  const forwarded = !!(
    ctx?.isForwarded ||
    ctx?.forwardingScore ||
    ctx?.forwardOrigin ||
    ctx?.forwardedNewsletterMessageInfo ||
    ctx?.businessMessageForwardInfo ||
    ctx?.forwardedAiBotMessageInfo
  );
  // Baileys also emits the protocol edit as messages.update with seconds
  // precision. Give both representations the same deterministic event ID.
  const revision =
    kind === 'edit'
      ? [Math.floor(timestamp / 1000), body?.text, body?.media?.key, mentions, quotedId, forwarded]
      : [];
  const eventId = createHash('sha256')
    .update(JSON.stringify([groupId, messageId, kind, ...revision]))
    .digest('hex');
  const parsed = eventSchema.safeParse({
    eventId,
    groupId,
    messageId,
    senderId: senderId ?? 'unknown',
    timestamp,
    kind,
    origin,
    fromMe,
    forwarded,
    text: body?.text ?? '',
    mentions,
    mentionsSelf: mentions.some((jid) => self.has(jid)),
    ...(quotedId ? { quotedId } : {}),
    attachments: body?.media ? [{ kind: body.media.kind, mime: body.mime, handle: handle() }] : [],
  });
  if (!parsed.success) return;
  const event = parsed.data;
  if (isDirectTag(event) && key.fromMe === false) event.replyHandle = handle();
  return {
    event,
    media: body?.media,
    participant: primary ? key.participant! : senderId,
    alternate,
    targetAuthor,
  };
}

export function deletion(key: WAMessageKey): WAMessage {
  return { key, messageStubType: WAMessageStubType.REVOKE };
}

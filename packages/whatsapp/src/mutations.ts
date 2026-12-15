import {
  decryptMessageAddon,
  proto,
  SECRET_ENC_TYPE,
  WAMessageStubType,
  type BaileysEventMap,
  type Contact,
  type MessageAddonDeps,
  type WAMessage,
  type WAMessageContent,
  type WASocket,
} from 'baileys';
import { envelope, expiring, inScope } from './normalize.ts';

type Origin = 'history' | 'live';

// With cached metadata Baileys 7.2.3 copies only the phone's body and time
// onto the placeholder, losing the recovered chat and retention flags. Its
// boolean sentinel still deduplicates requests but uses the full phone frame.
// Keep disqualifying placeholder metadata so it still vetoes the recovery.
export function preserveRecoveryFlags(cache: WASocket['placeholderResendCache'], groupId: string) {
  const set = cache.set.bind(cache);
  cache.set = (id, value) => {
    const frame = value as WAMessage;
    return set(id, frame && inScope(groupId, frame) && !expiring(frame) ? true : value);
  };
}

// Socket/chats emits the original upsert before processMessage. In 7.2.3 the
// event buffer Object.assigns updates onto that same object, even for different
// participants. A revoke can overwrite the entire key. Capture the original
// top-level fields before buffering and still respect the buffer's delivery,
// coalescing and deletion decisions. Dropped frames need no cache eviction.
export function onOriginals(
  ev: WASocket['ev'],
  groupId: string,
  receive: (frame: WAMessage, origin: Origin) => void,
) {
  const originals = new WeakMap<WAMessage, { frame: WAMessage; origin: Origin }>();
  const emit = ev.emit.bind(ev);
  ev.emit = (event, data) => {
    if (event === 'messages.upsert') {
      const upsert = data as BaileysEventMap['messages.upsert'];
      const { messages, type } = upsert;
      const origin = type === 'notify' && !Object.hasOwn(upsert, 'requestId') ? 'live' : 'history';
      for (const frame of messages) {
        if (inScope(groupId, frame) && frame.messageStubType !== WAMessageStubType.REVOKE)
          originals.set(frame, { frame: { ...frame }, origin });
        else originals.delete(frame);
      }
    }
    return emit(event, data);
  };
  ev.on('messages.upsert', ({ messages }) => {
    for (const message of messages) {
      const original = originals.get(message);
      if (!original) continue;
      originals.delete(message);
      receive(original.frame, original.origin);
    }
  });
}

// Both protocol edits and encrypted edits produce the same messages.update.
// It lacks the action ID, target chat, status flags and append/recovery origin.
// Authenticate the specific ciphertext instead of matching a lossy update by
// target ID or arrival order. Only consult local group secrets and aliases.
export async function decryptEdit(
  groupId: string,
  me: Contact,
  frame: WAMessage,
  deps: Pick<MessageAddonDeps, 'getParent' | 'lidMapping'>,
): Promise<WAMessageContent | undefined> {
  if (!inScope(groupId, frame) || expiring(frame)) return;
  const message = envelope(frame);
  const secret = message?.secretEncryptedMessage;
  if (
    secret?.secretEncType !== SECRET_ENC_TYPE.MESSAGE_EDIT ||
    secret.targetMessageKey?.remoteJid !== groupId ||
    !secret.targetMessageKey.id
  )
    return;
  const result = await decryptMessageAddon(
    {
      // The helper seeds its author and parent lookup from stanza alternates
      // before consulting lidMapping. Only use aliases learned on originals.
      key: { ...frame.key, participantAlt: undefined, remoteJidAlt: undefined },
      message: { secretEncryptedMessage: secret },
      messageTimestamp: frame.messageTimestamp,
    },
    { me, ...deps },
  );
  if (!result.ok || result.kind !== 'messageEdit') return;
  const edit = result.message.protocolMessage;
  if (
    !edit?.editedMessage ||
    (edit.type != null && edit.type !== proto.Message.ProtocolMessage.Type.MESSAGE_EDIT) ||
    (edit.key?.remoteJid && edit.key.remoteJid !== groupId)
  )
    return;
  // The authenticated addon kind and target ID are sufficient if the inner
  // protocol omits them. Baileys checks the inner ID when supplied.
  return {
    protocolMessage: {
      ...edit,
      type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
      key: {
        ...result.targetKey,
        participant: edit.key?.participant || result.targetKey.participant,
      },
    },
  };
}

import assert from 'node:assert/strict';
import test from 'node:test';
import { proto, type WAContextInfo, type WAMessage } from 'baileys';
import { normalize, deletion } from '../src/normalize.ts';

const group = '123-45@g.us';
const me = { id: '44:5@s.whatsapp.net', lid: '77:6@lid' };
const key = { remoteJid: group, id: 'ONE', fromMe: false, participant: '99:4@lid' };
const base = { key, messageTimestamp: 100 };
function tag(contextInfo: WAContextInfo = {}): WAMessage {
  return {
    ...base,
    message: {
      extendedTextMessage: {
        text: 'test',
        contextInfo: { mentionedJid: ['77@lid'], ...contextInfo },
      },
    },
  };
}
const live = (frame: WAMessage) => normalize(group, me, frame, 'live')?.event;

test('only the selected chat is inspected, without quotes, names or account context', () => {
  for (const remoteJid of [
    '44@s.whatsapp.net',
    '45@lid',
    'status@broadcast',
    '998@g.us',
    undefined,
  ]) {
    assert.equal(
      live({
        key: { ...key, remoteJid },
        get message(): never {
          throw Error('read unrelated payload');
        },
      }),
      undefined,
    );
  }
  const frame = {
    ...tag({
      remoteJid: '98@lid',
      stanzaId: 'SECRET',
      quotedMessage: { conversation: 'SECRET' },
      participant: 'SECRET',
    }),
    pushName: 'SECRET',
  };
  const event = live(frame)!;
  assert.equal(event.quotedId, undefined);
  assert.ok(!JSON.stringify(event).includes('SECRET'));
  assert.equal(event.senderId, '99@lid');
  assert.equal(event.timestamp, 100000);
  assert.deepEqual(event.mentions, ['77@lid']);
  assert.ok(event.replyHandle);
  assert.equal(event.eventId, live(frame)?.eventId);
  assert.equal(live(tag({ stanzaId: 'abc' }))?.quotedId, 'abc');
  assert.equal(live({ ...tag(), isGroupStatus: true }), undefined);
  assert.equal(
    live({ ...base, message: { viewOnceMessage: { message: tag().message } } }),
    undefined,
  );
});

test('only structured direct tags on live incoming content qualify', () => {
  for (const jid of ['44@s.whatsapp.net', '77:1@lid', '44:3@c.us', '77@hosted.lid']) {
    const event = live(tag({ mentionedJid: [jid] }))!;
    assert.ok(event.mentionsSelf);
    assert.ok(event.replyHandle);
  }
  for (const frame of [
    tag({ mentionedJid: ['44@lid', '77@s.whatsapp.net'] }),
    tag({ mentionedJid: [], quotedMessage: tag().message }),
    tag({ isForwarded: true }),
    tag({ forwardingScore: 1 }),
    tag({ forwardOrigin: proto.ContextInfo.ForwardOrigin.CHAT }),
    { ...tag(), key: { ...key, fromMe: true } },
    { ...tag(), key: { ...key, participantAlt: me.id } },
    { ...tag(), key: { ...key, participant: me.lid } },
    { ...base, message: { conversation: '@44 @77' } },
  ]) {
    const event = live(frame)!;
    assert.equal(event.replyHandle, undefined);
  }
  assert.equal(normalize(group, me, tag(), 'history')?.event.replyHandle, undefined);
});

test('protocol actions keep their target and flattened edits lack evidence', () => {
  const action = {
    type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
    key,
    editedMessage: tag().message,
    timestampMs: 102123,
  };
  const outer = { ...base, key: { ...key, id: 'TWO' } };
  const edit = live({ ...outer, message: { protocolMessage: action } })!;
  assert.equal(edit.messageId, key.id);
  assert.equal(edit.kind, 'edit');
  assert.equal(edit.timestamp, 102123);
  assert.equal(edit.replyHandle, undefined);
  assert.equal(
    live({
      ...base,
      messageTimestamp: 102,
      message: { editedMessage: { message: tag().message } },
    }),
    undefined,
  );
  assert.equal(
    live({ ...outer, message: { editedMessage: { message: { protocolMessage: action } } } })
      ?.eventId,
    edit.eventId,
  );
  assert.equal(
    live({
      ...outer,
      message: { protocolMessage: { ...action, key: { ...key, remoteJid: '454@g.us' } } },
    }),
    undefined,
  );
  const revoke = live({
    ...outer,
    message: { protocolMessage: { type: proto.Message.ProtocolMessage.Type.REVOKE, key } },
  })!;
  assert.equal(revoke.kind, 'delete');
  assert.equal(revoke.text, '');
  assert.equal(revoke.eventId, live(deletion(key))?.eventId);
});

test('only opaque handles cross the boundary for supported attachments', () => {
  const data = {
    mediaKey: Buffer.alloc(32, 7),
    directPath: '/SECRET?key=SECRET',
    url: 'https://SECRET.invalid',
    jpegThumbnail: Buffer.from('SECRET'),
  };
  for (const [type, kind, mime] of [
    ['audio', 'audio', 'audio/ogg'],
    ['image', 'image', 'image/jpeg'],
    ['video', 'video', 'video/mp4'],
    ['ptv', 'video', 'video/mp4'],
    ['document', 'pdf', 'application/pdf'],
  ] as const) {
    const event = live({
      ...base,
      message: { [type + 'Message']: { ...data, mimetype: mime + '; codecs=opus' } },
    })!;
    assert.ok(!JSON.stringify(event).includes('SECRET'));
    assert.equal(event.attachments[0]?.kind, kind);
    assert.equal(event.attachments[0]?.mime, mime);
    assert.ok(event.attachments[0]?.handle);
  }
  for (const directPath of ['//example.org', '/\\example.org', 'http://example.org', null]) {
    assert.equal(
      live({ ...base, message: { imageMessage: { ...data, directPath, mimetype: 'image/jpeg' } } }),
      undefined,
    );
  }
});

test('view-once text and disappearing content cannot become tag or memory events', () => {
  const original = tag();
  const flagged = proto.Message.fromObject({
    extendedTextMessage: {
      ...original.message!.extendedTextMessage,
      viewOnce: true,
    },
  });
  const message = proto.Message.decode(proto.Message.encode(flagged).finish());
  assert.equal(live({ ...base, message }), undefined);
  assert.equal(live(tag({ expiration: 3600 })), undefined);
  assert.equal(live(tag({ afterReadDuration: 30 })), undefined);
  assert.equal(
    live({ ...base, message: { ephemeralMessage: { message: original.message } } }),
    undefined,
  );
});

test('decoded retention timers exclude originals and edits but allow explicit zeroes', () => {
  const original = tag({ afterReadDuration: 0 });
  const edit = {
    ...base,
    key: { ...key, id: 'edit' },
    message: {
      protocolMessage: {
        key,
        type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
        editedMessage: original.message,
      },
    },
  };
  for (const frame of [original, edit]) {
    for (const markers of [
      { ephemeralDuration: 60 },
      { ephemeralExpirationTimestamp: 1 },
      { ephemeralExpirationTimestamp: 0, ephemeralDuration: 0 },
    ]) {
      const decoded = proto.WebMessageInfo.decode(
        proto.WebMessageInfo.encode({ ...frame, ...markers }).finish(),
      );
      for (const origin of ['live', 'history'] as const) {
        const incoming = normalize(group, me, { ...decoded, key: decoded.key! }, origin);
        assert.equal(!!incoming, markers.ephemeralDuration === 0);
      }
    }
  }
});

test('instant video notes share video privacy, media and mention checks', () => {
  const note = {
    mimetype: 'video/mp4',
    directPath: '/note',
    mediaKey: Buffer.alloc(32, 1),
    contextInfo: { mentionedJid: ['77@lid'] },
  };
  const project = (ptvMessage: proto.Message.IVideoMessage) =>
    live({ ...base, message: proto.Message.decode(proto.Message.encode({ ptvMessage }).finish()) });
  assert.ok(project(note)?.replyHandle);
  assert.equal(project({ ...note, viewOnce: true }), undefined);
  assert.equal(project({ ...note, directPath: '//other' }), undefined);
  assert.equal(project({ ...note, mediaKey: Buffer.alloc(31) }), undefined);
  assert.equal(project({ ...note, mimetype: 'audio/ogg' }), undefined);
  for (const contextInfo of [
    { expiration: 10 },
    { afterReadDuration: 10 },
    { isGroupStatus: true },
  ])
    assert.equal(project({ ...note, contextInfo }), undefined);
});

test('a valid protocol target does not override replacement privacy flags', () => {
  for (const editedMessage of [
    { viewOnceMessageV2: { message: tag().message } },
    { extendedTextMessage: { text: 'private', viewOnce: true } },
    { ephemeralMessage: { message: tag().message } },
    tag({ expiration: 3600 }).message,
    tag({ afterReadDuration: 30 }).message,
    tag({ isGroupStatus: true }).message,
  ]) {
    assert.equal(
      live({
        ...base,
        key: { ...key, id: 'edit' },
        message: {
          protocolMessage: {
            key,
            type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
            editedMessage,
          },
        },
      }),
      undefined,
    );
  }
});

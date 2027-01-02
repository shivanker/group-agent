import assert from 'node:assert/strict';
import test from 'node:test';
import { normalize } from '../src/normalize.ts';

const scope = {
  groupId: '123-45@g.us',
  deviceId: 'slot',
  self: '44@s.whatsapp.net',
  lid: '77@lid',
};
const message = {
  id: 'ONE',
  chat_id: scope.groupId,
  timestamp: '1970-01-01T01:01:40+01:00',
  from: '99@s.whatsapp.net',
  is_from_me: false,
  body: 'hello',
};
const hook = { event: 'message', device_id: scope.self, payload: message };
const project = (fields: Record<string, unknown>, event = 'message') =>
  normalize({ ...hook, event, payload: { ...message, ...fields } }, scope);

test('only the selected group, phone and optional session are accepted', () => {
  assert.ok(normalize({ ...hook, session_id: scope.deviceId }, scope));
  assert.ok(normalize(hook, scope));
  for (const input of [
    null,
    [],
    {},
    { ...hook, payload: null },
    { ...hook, event: 'message.reaction' },
    { ...hook, device_id: scope.deviceId },
    { ...hook, device_id: '44:1@s.whatsapp.net' },
    { ...hook, device_id: undefined },
    { ...hook, session_id: '' },
    { ...hook, session_id: null },
    { ...hook, session_id: 'other' },
  ])
    assert.equal(normalize(input, scope), undefined);
  for (const fields of [
    { chat_id: '999@g.us' },
    { chat_id: scope.self },
    { chat_id: 'status@broadcast' },
    { from: {} },
    { from_lid: scope.self },
    { id: '' },
    { timestamp: '100' },
    { timestamp: '2026-02-30T18:30:00Z' },
    { body: null },
    { poll: { type: 'vote' }, body: 'Poll vote: SECRET' },
    { selection: {}, body: 'Selected option SECRET' },
  ])
    assert.equal(project(fields), undefined);
});

test('temporary content is excluded even with direct mentions', () => {
  for (const flags of [
    { view_once: true },
    { expiration: 90 },
    { ephemeral: true },
    { after_read_duration: 60 },
    { is_group_status: true },
  ]) {
    const fields = { ...flags, mentions: [scope.self], original_message_id: 'ONE' };
    assert.equal(project(fields), undefined);
    assert.equal(project(fields, 'message.edited'), undefined);
  }
  assert.ok(project({ expiration: 0, view_once: false }));
});

test('only incoming structured tags get fresh handles and only the quote ID survives', () => {
  const fields = {
    from_lid: '12@lid',
    mentions: [scope.self],
    mentioned_jids: [scope.self],
    mentions_lid: [scope.lid],
    replied_to_id: 'QUOTE',
    quoted_body: 'SECRET',
    replied_to_sender: 'SECRET',
    from_name: 'SECRET',
    sender_display_name: 'SECRET',
    conversion: { conversion_data: 'SECRET' },
  };
  const { event, participant, alternate } = project(fields)!;
  assert.equal(event.senderId, message.from);
  assert.equal(participant, message.from);
  assert.equal(alternate, '12@lid');
  assert.equal(event.timestamp, 100000);
  assert.equal(event.quotedId, 'QUOTE');
  assert.deepEqual(event.mentions, [scope.self, scope.lid]);
  assert.ok(!JSON.stringify(event).includes('SECRET'));
  assert.ok(event.replyHandle);
  assert.notEqual(event.replyHandle, project(fields)!.event.replyHandle);
  assert.equal(event.eventId, project(fields)!.event.eventId);
  for (const field of ['mentions', 'mentioned_jids', 'mentions_lid']) {
    assert.ok(project({ [field]: ['77:4@lid'] })!.event.replyHandle);
  }
  const unresolved = project({ from: '12@lid', from_lid: '12@lid' })!;
  assert.equal(unresolved.event.senderId, '12@lid');
  assert.equal(unresolved.alternate, undefined);
  for (const changes of [
    { body: '@44 @77', replied_to_sender: scope.self, quoted_body: '@44' },
    { mentions: ['44@lid', '77@s.whatsapp.net', {}, null] },
    { ...fields, is_from_me: true },
    { ...fields, is_from_me: undefined },
    { ...fields, from: scope.self },
    { ...fields, from_lid: scope.lid },
    { ...fields, forwarded: true },
    { ...fields, forwarding_score: 1 },
  ])
    assert.equal(project(changes)!.event.replyHandle, undefined);
  assert.ok(project({ forwarding_score: 1 })!.event.forwarded);
  assert.ok(project({ from_lid: scope.lid })!.event.fromMe);
});

test('edits, revokes and local deletions use target IDs and match Baileys event IDs', () => {
  // Synthetic Baileys fixtures for ONE at Unix second 100, with a plain text edit.
  assert.equal(
    project({})!.event.eventId,
    '334887a512bee1dce05f1a99467e73e147d048cd177539494fcbfc04018b6f42',
  );
  const edit = { id: 'EDIT', original_message_id: 'ONE', body: 'changed', mentions: [scope.self] };
  const changed = project(edit, 'message.edited')!;
  assert.equal(
    changed.event.eventId,
    '18f139abf022386f4e5a156e9be323af1d6a2d8ab64854a0cfc5729c44541402',
  );
  assert.equal(changed.event.kind, 'edit');
  assert.equal(changed.event.messageId, 'ONE');
  assert.equal(changed.event.text, 'changed');
  assert.equal(changed.event.replyHandle, undefined);
  assert.equal(changed.targetAuthor, message.from);
  assert.notEqual(
    project({ ...edit, body: 'again' }, 'message.edited')!.event.eventId,
    changed.event.eventId,
  );
  const revoke = { id: 'REVOKE', revoked_message_id: 'ONE', revoked_chat: scope.groupId };
  const revoked = project(revoke, 'message.revoked')!;
  const deleted = normalize(
    {
      ...hook,
      event: 'message.deleted',
      payload: {
        chat_id: scope.groupId,
        deleted_message_id: 'ONE',
        timestamp: message.timestamp,
        from: '',
        was_from_me: true,
        original_content: 'SECRET',
        original_sender: 'SECRET',
      },
    },
    scope,
  )!;
  assert.equal(revoked.targetAuthor, undefined);
  assert.equal(deleted.targetAuthor, undefined);
  for (const { event } of [revoked, deleted]) {
    assert.equal(event.eventId, '618c02e12d0a0868f47222f5abf2635fa9dd0352bfb105ed4b053b5fd298399f');
    assert.equal(event.kind, 'delete');
    assert.equal(event.text, '');
    assert.ok(!JSON.stringify(event).includes('SECRET'));
  }
  assert.equal(project({ ...revoke, revoked_chat: '888@g.us' }, 'message.revoked'), undefined);
  for (const action of ['message.edited', 'message.revoked', 'message.deleted'])
    assert.equal(project({}, action), undefined);
});

const path = 'statics/media/123-SECRET-फ़ाइल.pdf';
const sha256 = Buffer.alloc(32, 7).toString('base64');
const media_info = { mime_type: 'application/pdf', file_sha256: sha256, file_name: 'SECRET' };

test('local downloads use signed hashes and opaque handles, including voice and video notes', () => {
  for (const [field, kind, mime] of [
    ['image', 'image', 'image/jpeg'],
    ['audio', 'audio', 'audio/ogg'],
    ['document', 'pdf', 'application/pdf'],
    ['video', 'video', 'video/mp4'],
    ['video_note', 'video', 'video/mp4'],
  ] as const) {
    const fields = {
      body: undefined,
      [field]: field === 'audio' ? path : { path, caption: 'caption' },
      media_info: { ...media_info, mime_type: mime + '; codecs=opus', ptt: field === 'audio' },
    };
    const { media, event } = project(fields)!;
    assert.deepEqual(media, { path: '123-SECRET-फ़ाइल.pdf', sha256 });
    assert.equal(event.text, field === 'audio' ? '' : 'caption');
    assert.equal(event.attachments[0]?.kind, kind);
    assert.equal(event.attachments[0]?.mime, mime);
    assert.ok(event.attachments[0]?.handle);
    assert.ok(!JSON.stringify(event).includes('SECRET'));
    assert.ok(!JSON.stringify(event).includes(sha256));
  }
});

test('unsupported or unbound media can contribute a caption but no attachment', () => {
  const doc = { body: undefined, document: path, media_info };
  for (const document of [
    'https://example.invalid/file',
    { url: path },
    '/statics/media/file',
    'statics/media/../file',
    'statics/media/..',
    'statics/media/a\\b',
    'elsewhere/file',
  ])
    assert.equal(project({ ...doc, document }), undefined);
  for (const file_sha256 of [
    undefined,
    'invalid',
    Buffer.alloc(31).toString('base64'),
    'A'.repeat(42) + 'B=',
  ]) {
    assert.equal(project({ ...doc, media_info: { ...media_info, file_sha256 } }), undefined);
  }
  assert.equal(
    project({ ...doc, media_info: { ...media_info, mime_type: 'image/png' } }),
    undefined,
  );
  assert.equal(project({ ...doc, media_info: undefined }), undefined);
  const { event, media } = project({
    image: { url: 'SECRET', caption: 'raw' },
    body: 'normalized',
  })!;
  assert.equal(event.text, 'normalized');
  assert.deepEqual(event.attachments, []);
  assert.equal(media, undefined);
});

// A direct chat with one person, whose phone JID names the chat.
const peer = '55@s.whatsapp.net';
const dm = { ...scope, groupId: peer };
const direct = (fields: Record<string, unknown>, event = 'message') =>
  normalize({ ...hook, event, payload: { ...message, chat_id: peer, from: peer, ...fields } }, dm);

test('a direct chat is accepted by its phone JID and every message of the person is addressed', () => {
  const { event } = direct({})!;
  assert.equal(event.groupId, peer);
  assert.deepEqual(event.mentions, []);
  assert.ok(event.replyHandle);
  // A group message with no tag still is not, and a group instance ignores the direct chat.
  assert.equal(project({})!.event.replyHandle, undefined);
  assert.equal(normalize({ ...hook, payload: { ...message, chat_id: peer } }, scope), undefined);
  assert.equal(direct({ chat_id: scope.groupId }), undefined);
  assert.equal(direct({ chat_id: '66@s.whatsapp.net' }), undefined);
  for (const groupId of [scope.self, '55:3@s.whatsapp.net', '55@lid', 'x55@s.whatsapp.net', ''])
    assert.equal(
      normalize({ ...hook, payload: { ...message, chat_id: groupId } }, { ...dm, groupId }),
      undefined,
    );
  // A reply to an older message and a voice note are addressed too.
  assert.ok(direct({ replied_to_id: 'OLDER' })!.event.replyHandle);
  const voice = direct({
    body: undefined,
    audio: path,
    media_info: { ...media_info, mime_type: 'audio/ogg; codecs=opus', ptt: true },
  })!;
  assert.equal(voice.event.attachments[0]?.kind, 'audio');
  assert.ok(voice.event.replyHandle);
});

test("in a direct chat the agent's own messages get no handle, and a forward does", () => {
  for (const fields of [
    { is_from_me: true, from: scope.self },
    { is_from_me: true, from: '77@lid' },
    { from_lid: scope.lid, from: peer },
  ]) {
    const { event } = direct(fields)!;
    assert.equal(event.fromMe, true);
    assert.equal(event.replyHandle, undefined);
  }
  assert.equal(direct({ is_from_me: undefined })!.event.replyHandle, undefined);
  for (const fields of [{ forwarded: true }, { forwarding_score: 2 }]) {
    const { event } = direct(fields)!;
    assert.ok(event.forwarded);
    assert.ok(event.replyHandle);
  }
  // In a group a forwarded tag still is not one.
  const tag = { mentions: [scope.self], forwarded: true };
  assert.equal(project(tag)!.event.replyHandle, undefined);
  // Reactions and receipts are ignored, as in a group.
  for (const event of ['message.reaction', 'message.ack'])
    assert.equal(direct({ reaction: '👍', reacted_message_id: 'ONE' }, event), undefined);
});

test('in a direct chat another sender is ignored, but an unresolved LID is kept', () => {
  // Such as a bot that WhatsApp puts in the chat, by number or by another kind of JID.
  for (const from of ['66@s.whatsapp.net', '66:2@s.whatsapp.net', '66@bot', '66@g.us'])
    for (const event of ['message', 'message.edited', 'message.revoked'])
      assert.equal(
        direct({ from, original_message_id: 'ONE', revoked_message_id: 'ONE' }, event),
        undefined,
      );
  const unresolved = direct({ from: '88@lid' })!;
  assert.equal(unresolved.event.senderId, '88@lid');
  assert.ok(unresolved.event.replyHandle);
  assert.equal(direct({ from: '55:4@s.whatsapp.net' })!.event.senderId, peer);
  assert.ok(direct({ from: scope.self, is_from_me: true })!.event.fromMe);
  // A group keeps every member.
  assert.ok(project({ from: '66@s.whatsapp.net' }));
});

test('edits and revokes in a direct chat name their author, as the sender sees the chat', () => {
  const edit = direct(
    { id: 'EDIT', original_message_id: 'ONE', body: 'changed' },
    'message.edited',
  )!;
  assert.equal(edit.event.kind, 'edit');
  assert.equal(edit.event.replyHandle, undefined);
  assert.equal(edit.targetAuthor, peer);
  const revoke = { id: 'REVOKE', revoked_message_id: 'ONE', chat_lid: '88@lid' };
  for (const revoked_chat of [undefined, peer, '88@lid', scope.self, scope.lid]) {
    const revoked = direct({ ...revoke, revoked_chat }, 'message.revoked')!;
    assert.equal(revoked.event.kind, 'delete');
    assert.equal(revoked.event.messageId, 'ONE');
    assert.equal(revoked.targetAuthor, peer);
  }
  for (const revoked_chat of ['66@s.whatsapp.net', '99@lid', scope.groupId])
    assert.equal(direct({ ...revoke, revoked_chat }, 'message.revoked'), undefined);
  const own = direct({ ...revoke, from: scope.self, is_from_me: true }, 'message.revoked')!;
  assert.equal(own.event.fromMe, true);
  assert.equal(own.targetAuthor, scope.self);
  const local = normalize(
    {
      ...hook,
      event: 'message.deleted',
      payload: { chat_id: peer, deleted_message_id: 'ONE', timestamp: message.timestamp, from: '' },
    },
    dm,
  )!;
  assert.equal(local.event.kind, 'delete');
  assert.equal(local.targetAuthor, undefined);
  // A group revoke still has no author, so that an admin's removal counts.
  assert.equal(
    project({ ...revoke, revoked_chat: scope.groupId }, 'message.revoked')!.targetAuthor,
    undefined,
  );
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { proto, type WAMessageKey } from 'baileys';
import { InvalidCapability, Throttled } from '../../../src/shared/adapter.ts';
import { postsPerHour } from '../../../src/transport/queue.ts';
import { authentication, messages, openState } from '../src/state.ts';
import { deletion, normalize } from '../src/normalize.ts';

const group = '123@g.us';
const me = { id: '1:2@s.whatsapp.net', lid: '66:2@lid' };
const key = { remoteJid: group, id: 'msg', participant: '33@lid', fromMe: false };
const frame = {
  key,
  messageTimestamp: Math.floor(Date.now() / 1000),
  message: {
    imageMessage: {
      contextInfo: { mentionedJid: ['66@lid'] },
      mimetype: 'image/jpeg',
      mediaKey: Buffer.alloc(32, 1),
      directPath: '/test',
    },
  },
};
function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wa-state-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('account state is private, exclusive and bound to one group', async (t) => {
  const dir = temp(t);
  const db = openState(dir, group);
  const file = join(dir, 'whatsapp/state.sqlite');
  assert.equal(statSync(join(dir, 'whatsapp')).mode & 0o777, 0o700);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.throws(() => openState(dir, group), /locked/);
  const probe = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
   import {DatabaseSync} from 'node:sqlite';
   import assert from 'node:assert/strict';
   const db=new DatabaseSync(process.argv[1]);
   assert.throws(()=>db.exec('BEGIN IMMEDIATE'),/locked/);
   db.close();
  `,
      file,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(probe.status, 0, probe.stderr);
  assert.throws(() => messages(db, '999@g.us'));
  const { auth, save } = authentication(db, group);
  auth.creds.me = { ...me, name: 'SECRET' };
  auth.creds.additionalData = 'SECRET';
  auth.creds.processedHistoryMessages = [{ key: { id: 'SECRET' } }];
  save();
  const secret = { secret: Buffer.alloc(32, 1) };
  await auth.keys.set({
    'message-secret': { [group + '_33@lid_msg']: secret, '999@g.us_SECRET': secret },
    'sender-key': { [group + '::33::0']: Buffer.alloc(10), '999@g.us::SECRET': Buffer.alloc(10) },
    'device-list': { SECRET: ['1'] },
    'lid-mapping': { SECRET: '4' },
    session: { '33.0': Buffer.from([9, 7]) },
  });
  db.close();
  assert.ok(!readFileSync(file).includes('SECRET'));
  assert.throws(() => openState(dir, '999@g.us'), /different group/);
  assert.throws(() => openState(dir, '123@s.whatsapp.net'), /groups only/);
  const again = openState(dir, group);
  const restored = authentication(again, group).auth;
  assert.deepEqual(restored.creds.me, me);
  assert.deepEqual(restored.creds.noiseKey, auth.creds.noiseKey);
  assert.deepEqual((await restored.keys.get('session', ['33.0']))['33.0'], Buffer.from([9, 7]));
  assert.deepEqual(await collect(restored.keys.listIds!('message-secret')), [
    group + '_33@lid_msg',
  ]);
  assert.deepEqual(await collect(restored.keys.listIds!('sender-key')), [group + '::33::0']);
  await restored.keys.set({ session: { '33.0': null } });
  assert.deepEqual(Object.keys(await restored.keys.get('session', ['33.0'])), []);
  again.close();
  const link = temp(t);
  symlinkSync(dir, join(link, 'whatsapp'));
  assert.throws(() => openState(link, group));
});

test('outbox, deduplication, capability consumption and revocation survive restart', (t) => {
  const dir = temp(t);
  const db = openState(dir, group);
  const queue = messages(db, group);
  const fresh = normalize(group, me, frame, 'live')!;
  const handle = fresh.event.replyHandle!;
  const attachment = fresh.event.attachments[0]!.handle;
  assert.ok(queue.accept(fresh));
  assert.equal(queue.accept(normalize(group, me, frame, 'live')!), false);
  assert.throws(() => queue.consume(attachment));
  assert.throws(() => queue.media(handle));
  assert.deepEqual(queue.consume(handle), { id: 'msg', participant: '33@lid' });
  db.close();
  const again = openState(dir, group);
  const restored = messages(again, group);
  assert.deepEqual(restored.next(), fresh.event);
  assert.throws(() => restored.consume(handle));
  assert.deepEqual(restored.media(attachment), fresh.media);
  restored.ack(fresh.event.eventId);
  assert.equal(restored.next(), undefined);
  assert.equal(restored.accept(fresh), false);
  const edit = normalize(
    group,
    me,
    {
      ...frame,
      messageTimestamp: 12,
      message: {
        protocolMessage: {
          type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
          key,
          editedMessage: frame.message,
        },
      },
    },
    'live',
  )!;
  assert.ok(restored.accept(edit));
  assert.throws(() => restored.media(attachment));
  assert.deepEqual(restored.media(edit.event.attachments[0]!.handle), edit.media);
  assert.ok(restored.accept(normalize(group, me, deletion(key), 'live')!));
  assert.throws(() => restored.media(edit.event.attachments[0]!.handle));
  assert.equal(restored.accept(fresh), false);
  assert.equal(restored.accept(edit), false);
  assert.deepEqual(restored.activeIds(), []);
  again.close();
});

test('a failed outbox insert leaves no capability or deduplication marker', (t) => {
  const db = openState(temp(t), group);
  const queue = messages(db, group);
  const fresh = normalize(group, me, frame, 'live')!;
  db.exec(
    "CREATE TRIGGER fail BEFORE INSERT ON outbox BEGIN SELECT raise(ABORT,'test fault'); END",
  );
  assert.throws(() => queue.accept(fresh), /test fault/);
  assert.throws(() => queue.consume(fresh.event.replyHandle!));
  db.exec('DROP TRIGGER fail');
  assert.ok(queue.accept(fresh));
  assert.ok(queue.accept(normalize(group, me, deletion(key), 'live')!));
  assert.throws(() => queue.consume(fresh.event.replyHandle!));
  db.close();
});

async function collect(ids: AsyncIterable<string>) {
  const result = [];
  for await (const id of ids) result.push(id);
  return result;
}

test('only the original group author can edit, even across restart and address changes', (t) => {
  const dir = temp(t);
  const db = openState(dir, group);
  const pn = '111@s.whatsapp.net';
  const lid = '33@lid';
  const original = { ...key, participant: '111:4@s.whatsapp.net', participantAlt: lid };
  const initial = messages(db, group);
  const fresh = normalize(group, me, { ...frame, key: original }, 'live')!;
  assert.ok(initial.accept(fresh));
  assert.equal(initial.next()?.senderId, lid);
  initial.ack(fresh.event.eventId);
  db.close();

  const again = openState(dir, group);
  t.after(() => again.close());
  const queue = messages(again, group);
  assert.equal(queue.alternate(pn), lid);
  assert.equal(queue.alternate(lid), pn);
  const action = proto.Message.ProtocolMessage.Type;
  function mutate(
    actor: WAMessageKey,
    target: WAMessageKey,
    type: proto.Message.ProtocolMessage.Type = action.MESSAGE_EDIT,
  ) {
    const incoming = normalize(
      group,
      me,
      {
        key: { ...key, ...actor, id: 'mutation' },
        messageTimestamp: 10,
        message: {
          protocolMessage: { type, key: target, editedMessage: { conversation: 'changed' } },
        },
      },
      'live',
    )!;
    return queue.accept(incoming);
  }
  const intruder = { participant: '555@lid' };
  assert.equal(mutate(intruder, key), false);
  assert.equal(mutate(intruder, { ...key, ...intruder }), false);
  assert.equal(mutate({ ...intruder, participantAlt: pn }, key), false);
  assert.equal(mutate({ participant: '33@s.whatsapp.net' }, key), false);
  assert.equal(mutate(key, { ...key, ...intruder }), false);
  assert.equal(mutate(key, { ...key, id: 'missing' }), false);
  assert.equal(mutate(intruder, { ...key, ...intruder }, action.REVOKE), false);
  assert.equal(mutate(intruder, { id: key.id }, action.REVOKE), false);
  assert.equal(queue.next(), undefined);
  assert.deepEqual(queue.media(fresh.event.attachments[0]!.handle), fresh.media);
  assert.deepEqual(queue.consume(fresh.event.replyHandle!), {
    id: key.id,
    participant: original.participant,
  });
  assert.ok(mutate({ participant: lid, participantAlt: pn }, { ...key, participant: pn }));
  const edit = queue.next()!;
  assert.equal(edit.senderId, lid);
  assert.equal(edit.kind, 'edit');
  queue.ack(edit.eventId);
  assert.throws(() => queue.media(fresh.event.attachments[0]!.handle));
  assert.ok(mutate(intruder, key, action.REVOKE));
  assert.equal(queue.next()?.kind, 'delete');
  assert.equal(queue.next()?.senderId, intruder.participant);
});

test('participant mappings are one-to-one, group local and learned only from accepted originals', (t) => {
  const db = openState(temp(t), group);
  t.after(() => db.close());
  const queue = messages(db, group);
  const pn = '111@s.whatsapp.net';
  const lid = '33@lid';
  function accept(id: string, participant: string, participantAlt?: string) {
    return queue.accept(
      normalize(
        group,
        me,
        {
          key: { ...key, id, participant, participantAlt },
          messageTimestamp: 1,
          message: { extendedTextMessage: { text: 'hello', contextInfo: { mentionedJid: [lid] } } },
        },
        'live',
      )!,
    );
  }
  assert.ok(accept('first', pn));
  assert.equal(accept('first', pn, '66@lid'), false);
  assert.equal(queue.alternate(pn), null);
  assert.ok(accept('second', lid, pn));
  assert.ok(accept('third', pn, lid));
  assert.ok(accept('fourth', lid));
  assert.equal(accept('conflict', '112@s.whatsapp.net', lid), false);
  assert.equal(accept('conflict', pn, '112@lid'), false);
  assert.equal(accept('same', lid, '112@lid'), false);
  for (const id of ['first', 'second', 'third', 'fourth']) {
    const event = queue.next()!;
    assert.equal(event.messageId, id);
    assert.equal(event.senderId, pn);
    if (id !== 'first') assert.deepEqual(event.mentions, [pn]);
    queue.ack(event.eventId);
  }
  assert.equal(queue.next(), undefined);
  const other = openState(temp(t), '100@g.us');
  assert.equal(messages(other, '100@g.us').alternate(lid), null);
  other.close();
});

test('a compatible alternate can revoke a PN original without authorizing edits or binding aliases', (t) => {
  const db = openState(temp(t), group);
  t.after(() => db.close());
  const queue = messages(db, group);
  const pn = '111@s.whatsapp.net';
  const fresh = normalize(group, me, { ...frame, key: { ...key, participant: pn } }, 'live')!;
  assert.ok(queue.accept(fresh));
  const reply = fresh.event.replyHandle!;
  const media = fresh.event.attachments[0]!.handle;
  const action = proto.Message.ProtocolMessage.Type;
  function mutate(type: proto.Message.ProtocolMessage.Type, participant?: string) {
    return queue.accept(
      normalize(
        group,
        me,
        {
          ...frame,
          key: { ...key, id: 'action', participantAlt: pn },
          message: {
            protocolMessage: {
              type,
              key: { remoteJid: group, id: key.id, participant },
              editedMessage: { conversation: 'changed' },
            },
          },
        },
        'live',
      )!,
    );
  }
  assert.equal(mutate(action.MESSAGE_EDIT, pn), false);
  assert.equal(mutate(action.REVOKE, '999@lid'), false);
  assert.deepEqual(queue.media(media), fresh.media);
  queue.checkReply(reply, fresh.event.timestamp);
  assert.ok(mutate(action.REVOKE));
  assert.throws(() => queue.media(media));
  assert.throws(() => queue.consume(reply, fresh.event.timestamp));
  assert.equal(queue.alternate(pn), null);
});

test('a later original joins compatible singletons using the first known sender', (t) => {
  const pn = '111@s.whatsapp.net';
  const lid = '33@lid';
  for (const [first, second] of [
    [pn, lid],
    [lid, pn],
  ] as const) {
    const dir = temp(t);
    const db = openState(dir, group);
    const queue = messages(db, group);
    function original(id: string, participant: string, participantAlt?: string) {
      return normalize(
        group,
        me,
        {
          ...frame,
          key: { ...key, id, participant, participantAlt },
          message: {
            extendedTextMessage: { text: 'hello', contextInfo: { mentionedJid: [second] } },
          },
        },
        'live',
      )!;
    }
    assert.ok(queue.accept(original('first', first)));
    assert.ok(queue.accept(original('second', second)));
    assert.equal(queue.accept(original('first', second, first)), false);
    assert.equal(queue.alternate(first), null);
    assert.ok(queue.accept(original('joined', second, first)));
    assert.equal(queue.accept(original('conflict', '999@lid', pn)), false);
    assert.equal(queue.accept(original('conflict', '999@s.whatsapp.net', lid)), false);
    for (const sender of [first, second, first]) {
      const event = queue.next()!;
      assert.equal(event.senderId, sender);
      if (event.messageId === 'joined') assert.deepEqual(event.mentions, [first]);
      queue.ack(event.eventId);
    }
    db.close();
    const restored = openState(dir, group);
    assert.equal(messages(restored, group).alternate(first), second);
    assert.equal(messages(restored, group).alternate(second), first);
    restored.close();
  }
});

test('an issued reply expires even if the worker was offline', (t) => {
  const db = openState(temp(t), group);
  t.after(() => db.close());
  const queue = messages(db, group);
  const tagged = normalize(group, me, frame, 'live')!;
  queue.accept(tagged);
  assert.throws(
    () => queue.consume(tagged.event.replyHandle!, tagged.event.timestamp + 601_000),
    /consumed/,
  );
});

test('a posted message is accepted once per trace, and only scheduled ones are capped by the hour', (t) => {
  const dir = temp(t);
  let db = openState(dir, group);
  t.after(() => db.close());
  let queue = messages(db, group);
  const request = normalize(group, me, frame, 'live')!;
  queue.accept(request);
  const now = request.event.timestamp;
  const trace = (n: number) => n.toString(16).padStart(32, '0');
  const post = (n: number, quotedId?: string, time = now, scheduled = true) =>
    queue.claimPost(trace(n), quotedId, scheduled, time);
  assert.deepEqual(post(0, 'msg'), { id: 'msg', participant: '33@lid' });
  assert.equal(post(1, 'unknown'), undefined);
  assert.equal(post(2), undefined);
  assert.throws(() => post(0, 'msg'), InvalidCapability);
  // Nothing is posted for a deleted request, and the refusal spends no trace.
  queue.accept(normalize(group, me, deletion({ ...key, fromMe: false }), 'live')!);
  assert.throws(() => post(3, 'msg'), InvalidCapability);
  assert.equal(post(3), undefined);
  // A spent trace stays spent across a restart.
  db.close();
  db = openState(dir, group);
  queue = messages(db, group);
  assert.throws(() => post(3), InvalidCapability);

  // The outcome of an API request neither fills the hour nor is stopped by a full one.
  for (let n = 200; n < 200 + postsPerHour; n++) post(n, undefined, now, false);
  for (let n = 4; n < postsPerHour; n++) post(n);
  assert.throws(() => post(100, undefined, now + 3_599_000), Throttled);
  assert.equal(queue.claimPost(trace(300), undefined, undefined, now), undefined);
  assert.throws(() => post(300, undefined, now, false), InvalidCapability);
  // A refused message spends nothing, so it can go out once the hour has passed.
  assert.equal(post(100, undefined, now + 3_600_000), undefined);
});

test('a store from before outcomes were told apart keeps its posts and counts them', (t) => {
  const dir = temp(t);
  let db = openState(dir, group);
  db.exec(
    'DROP TABLE posts; CREATE TABLE posts (trace TEXT PRIMARY KEY, timestamp INTEGER NOT NULL) STRICT',
  );
  const now = Date.now();
  for (let n = 0; n < postsPerHour; n++)
    db.prepare('INSERT INTO posts(trace,timestamp) VALUES(?,?)').run('old' + n, now);
  db.close();
  db = openState(dir, group);
  t.after(() => db.close());
  const queue = messages(db, group);
  assert.throws(() => queue.claimPost('old1', undefined, false, now), InvalidCapability);
  assert.throws(() => queue.claimPost('new', undefined, true, now), Throttled);
  assert.equal(queue.claimPost('new', undefined, false, now), undefined);
});

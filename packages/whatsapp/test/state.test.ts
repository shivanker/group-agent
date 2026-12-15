import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { authentication, messages, openState } from '../src/state.ts';
import { deletion, normalize } from '../src/normalize.ts';

const group = '123@g.us';
const me = { id: '1:2@s.whatsapp.net', lid: '66:2@lid' };
const key = { remoteJid: group, id: 'msg', participant: '33@lid', fromMe: false };
const frame = {
  key,
  messageTimestamp: 1,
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
  assert.throws(() => openState(dir, '123@s.whatsapp.net'), /Invalid/);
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
    { ...frame, messageTimestamp: 12, message: { editedMessage: { message: frame.message } } },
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

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate as settled } from 'node:timers/promises';
import type { ChatEvent } from '../../src/shared/event.ts';
import { messages, openState, replyWindowMs } from '../../src/transport/queue.ts';
import { reactions } from '../../src/transport/reactions.ts';

const group = '123@g.us';
const start = 1_000_000_000;

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'reactions-'));
  const db = openState(dir, group, 'gowa');
  const queue = messages(db, group);
  const state = { now: start, ready: true };
  const sent: string[] = [];
  let send = async (_id: string, _emoji: string): Promise<void> => {};
  const open = () =>
    reactions(db, {
      send: ({ id, participant }, emoji) => {
        assert.equal(participant, '9@lid');
        sent.push(id + (emoji || ' off'));
        return send(id, emoji);
      },
      ready: () => state.ready,
      now: () => state.now,
    });
  let eyes = open();
  t.after(() => {
    eyes.stop();
    if (db.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function event(id: string, fields: Partial<ChatEvent> = {}): ChatEvent {
    const result: ChatEvent = {
      eventId: id + (fields.kind ?? ''),
      groupId: group,
      messageId: id,
      senderId: '9@lid',
      timestamp: start,
      kind: 'message',
      origin: 'live',
      fromMe: false,
      forwarded: false,
      text: 'when?',
      mentions: ['1@lid'],
      mentionsSelf: true,
      attachments: [],
      ...(!fields.kind && { replyHandle: id.repeat(24) }),
      ...fields,
    };
    assert.ok(queue.accept({ event: result, participant: '9@lid' }));
    return result;
  }
  return {
    db,
    queue,
    state,
    sent,
    event,
    eyes: () => eyes,
    onSend: (next: typeof send) => (send = next),
    restart() {
      eyes.stop();
      eyes = open();
    },
  };
}

test('a tag shows 👀 once the core has it, and an untagged reply only when the core asks', async (t) => {
  const { eyes, event, queue, sent } = setup(t);
  const tag = event('a');
  const reply = event('b', { mentions: [], mentionsSelf: false, quotedId: 'x', quotesSelf: true });
  await settled();
  assert.deepEqual(sent, []);
  eyes().delivered(tag);
  eyes().delivered(reply);
  eyes().set('unknown'.repeat(4), true);
  await settled();
  assert.deepEqual(sent, ['a👀']);
  eyes().set(reply.replyHandle!, true);
  await settled();
  // The attempt ended without an answer. Its handle is still unspent.
  eyes().set(reply.replyHandle!, false);
  await settled();
  eyes().wake(queue.consume(tag.replyHandle!, start).id);
  await settled();
  eyes().set(tag.replyHandle!, true);
  eyes().sweep();
  await settled();
  assert.deepEqual(sent, ['a👀', 'b👀', 'b off', 'a off']);
});

test('a fast reply never leaves a 👀 behind, whichever of the two is slow', async (t) => {
  const { eyes, event, queue, sent, onSend } = setup(t);
  const slow = Promise.withResolvers<void>();
  onSend((_, emoji) => (emoji ? slow.promise : Promise.resolve()));
  const tag = event('a');
  eyes().delivered(tag);
  await settled();
  eyes().wake(queue.consume(tag.replyHandle!, start).id);
  await settled();
  assert.deepEqual(sent, ['a👀']);
  slow.resolve();
  await settled();
  assert.deepEqual(sent, ['a👀', 'a off']);
  // Spent between the delivery and the moment the reaction would go out.
  const next = event('b');
  eyes().delivered(next);
  eyes().wake(queue.consume(next.replyHandle!, start).id);
  await settled();
  assert.equal(sent.length, 2);
});

test('an edit takes 👀 off, a deletion forgets it, and one past the reply window goes at the next start', async (t) => {
  const { db, eyes, event, sent, state, restart } = setup(t);
  for (const id of ['a', 'b', 'c']) eyes().delivered(event(id));
  await settled();
  eyes().delivered(event('a', { kind: 'edit', text: 'never mind' }));
  eyes().delivered(event('b', { kind: 'delete', text: '' }));
  await settled();
  assert.deepEqual(sent.splice(0), ['a👀', 'b👀', 'c👀', 'a off']);
  restart();
  await settled();
  assert.deepEqual(sent, []);
  state.now += replyWindowMs + 1;
  state.ready = false;
  restart();
  await settled();
  assert.deepEqual(sent, []);
  state.ready = true;
  eyes().sweep();
  await settled();
  assert.deepEqual(sent, ['c off']);
  assert.deepEqual(db.prepare('SELECT id FROM reactions').all(), []);
});

test('a failed reaction reaches nobody, and taking one off is tried again only so often', async (t) => {
  const { db, eyes, event, queue, sent, onSend } = setup(t);
  onSend(async () => {
    throw new Error('offline');
  });
  const tag = event('a');
  eyes().delivered(tag);
  await settled();
  eyes().sweep();
  await settled();
  // It may have arrived all the same, so it is taken off but not sent again.
  assert.deepEqual(sent.splice(0), ['a👀']);
  eyes().wake(queue.consume(tag.replyHandle!, start).id);
  for (let i = 0; i < 20; i++) {
    await settled();
    eyes().sweep();
  }
  assert.deepEqual(sent, Array(10).fill('a off'));
  eyes().stop();
  db.close();
  eyes().set(tag.replyHandle!, true);
  eyes().sweep();
  eyes().wake('a');
});

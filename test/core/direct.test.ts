import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { instructions, oneToOne } from '../../src/core/answer.ts';
import * as consolidate from '../../src/core/consolidate.ts';
import { forChat } from '../../src/core/direct.ts';
import { Memory } from '../../src/core/memory/index.ts';
import { defaults, directDefaults, type Defaults } from '../../src/core/memory/preferences.ts';
import * as organize from '../../src/core/organize.ts';
import { runNext, type Adapter } from '../../src/core/worker.ts';
import { isDirectTag } from '../../src/shared/event.ts';
import { fakeGate, features, message, question } from './fixtures.ts';

const person = '447700900123@s.whatsapp.net';
const group = '120363000000000001@g.us';

// One chat whose model is scripted. "persona" is written to starting-persona.md before the first start.
function chat(t: TestContext, groupId: string, persona?: string) {
  t.mock.method(console, 'warn', () => {});
  const dataDir = mkdtempSync(join(tmpdir(), 'direct-'));
  let memory: Memory | undefined;
  t.after(() => {
    memory?.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  if (persona !== undefined) writeFileSync(join(dataDir, 'starting-persona.md'), persona);
  const open = () =>
    (memory = new Memory({ dataDir, groupId, embeddings: false, fetchImportedLinks: false }));
  const state = { memory: open(), replies: [] as string[], systems: [] as string[] };
  const script: string[] = [];
  const adapter: Adapter = {
    media: async () => Buffer.from(''),
    reply: async (_, text) => void state.replies.push(text),
  };
  const gate = fakeGate({
    complete: async ({ system, prompt }) => {
      state.systems.push(system);
      assert.equal(JSON.parse(prompt).replyToYou, false);
      const next = script.shift();
      if (next === undefined) throw new Error('Unscripted model call');
      return next;
    },
  });
  let id = 0;
  return Object.assign(state, {
    dataDir,
    reopen() {
      state.memory.close();
      state.memory = open();
    },
    /** Whether a message from the person, with no tag, is answered. */
    async send(text: string, ...outputs: string[]) {
      script.push(...outputs);
      state.memory.ingest(message(++id, text, { groupId, replyHandle: 'r'.repeat(32) }));
      return runNext({ memory: state.memory, features, adapter, gate: () => gate }, 'reply');
    },
    persona: () =>
      state.memory.preferences().flatMap((entry) => (entry.list === 'persona' ? [entry.text] : [])),
  });
}
const say = (text: string, ...preferences: object[]) =>
  JSON.stringify({ action: 'answer', text, preferences });

test('in a direct chat a message with no tag is answered, and in a group it still is not', async (t) => {
  const direct = chat(t, person);
  assert.ok(isDirectTag(message(1, 'hi', { groupId: person })));
  assert.ok(await direct.send('hi', say('Hello!')));
  assert.deepEqual(direct.replies, ['Hello!']);
  // Its own, forwarded and history messages are not.
  for (const fields of [{ fromMe: true }, { forwarded: true }, { origin: 'history' as const }])
    assert.equal(isDirectTag(message(1, 'hi', { groupId: person, ...fields })), false);

  const room = chat(t, group);
  assert.equal(isDirectTag(message(1, 'hi', { groupId: group })), false);
  assert.equal(await room.send('hi'), false);
  assert.ok(isDirectTag(question(1, 'hi', { groupId: group })));
});

test('a direct chat gets the one-to-one wording and defaults, and a group keeps its own', async (t) => {
  const direct = chat(t, person);
  await direct.send('hi', say('Hello!'));
  const system = direct.systems[0]!;
  assert.match(system, /you talk one to one with a single person/);
  assert.match(system, /You are talking one to one with this person/);
  assert.deepEqual(direct.persona(), directDefaults.persona);
  assert.doesNotMatch(system, /replyToYou/);

  const room = chat(t, group);
  room.memory.ingest(question(1, '@123456789 hi', { groupId: group }));
  await runNext({
    memory: room.memory,
    features,
    adapter: { media: async () => Buffer.from(''), reply: async () => {} },
    gate: () =>
      fakeGate({
        complete: async ({ system }) => {
          room.systems.push(system);
          return say('Hi all!');
        },
      }),
  });
  assert.match(room.systems[0]!, /you are a member of this group who happens to be an AI/);
  assert.match(room.systems[0]!, /You are part of this group/);
  assert.deepEqual(room.persona(), defaults.persona);
});

test('every one-to-one rewording still matches, and no group or member wording is left', () => {
  const persona = directDefaults.persona.map((text, i) => ({
    id: i + 1,
    list: 'persona' as const,
    text,
  }));
  const prompts = [
    ...(['question', 'run', 'outcome'] as const).map((occasion) => ({
      text: instructions(true, true, true, occasion, persona),
      rewording: oneToOne,
    })),
    { text: organize.system, rewording: organize.oneToOne },
    { text: consolidate.system, rewording: consolidate.oneToOne },
  ];
  for (const { text, rewording } of prompts) {
    assert.equal(forChat(group, text, rewording), text);
    const direct = forChat(person, text, rewording);
    // A lookup's name and the kind of label that stands for a person stay as they are.
    const left = direct.replace(/search_group|member labels|member-0123456789/g, '');
    assert.doesNotMatch(left, /\bgroups?\b|\bmembers?\b|\bmember's\b|\bmembers'/i);
  }
  for (const [from] of [...oneToOne, ...organize.oneToOne, ...consolidate.oneToOne])
    assert.ok(
      prompts.some(({ text }) => text.includes(from)),
      'Stale rewording: ' + from.slice(0, 60),
    );
});

test('starting-persona.md seeds the persona once and never replaces one that the chat changed', async (t) => {
  const direct = chat(t, person, '# Su\n- You are Su, a calm running coach.\n\n- Call them Sam.\n');
  const seeded = ['You are Su, a calm running coach.', 'Call them Sam.'];
  assert.deepEqual(direct.persona(), seeded);
  assert.deepEqual(
    direct.memory.preferences().flatMap((x) => (x.list === 'whatsapp' ? [x.text] : [])),
    directDefaults.whatsapp,
  );
  await direct.send('be brief', say('OK.', { list: 'persona', add: 'Be brief.' }));
  assert.deepEqual(direct.persona(), [...seeded, 'Be brief.']);

  // A later starting-persona.md seeds nothing, and a reset goes back to what it says then.
  writeFileSync(join(direct.dataDir, 'starting-persona.md'), 'You are Su, a cheerful coach.\n');
  direct.reopen();
  assert.deepEqual(direct.persona(), [...seeded, 'Be brief.']);
  await direct.send('start over', say('Done.', { list: 'persona', reset: true }));
  assert.deepEqual(direct.persona(), ['You are Su, a cheerful coach.']);

  // Without the file, a reset gives the defaults for the kind of chat.
  const room = chat(t, group);
  assert.deepEqual(room.persona(), defaults.persona);
});

test('a starting-persona.md that does not fit stops the start', (t) => {
  for (const text of [
    '',
    '# only a heading\n',
    'x'.repeat(501),
    ('y'.repeat(400) + '\n').repeat(7),
  ])
    assert.throws(() => chat(t, person, text), /persona/);
  const start: Defaults = chat(t, group, 'Be dry.').memory.start;
  assert.deepEqual(start, { ...defaults, persona: ['Be dry.'] });
});

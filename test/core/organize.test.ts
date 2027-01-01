import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Note } from '../../src/core/memory/index.ts';
import { maxIndex, maxPage } from '../../src/core/memory/pages.ts';
import { maxOperations, notesPerPass } from '../../src/core/organize.ts';
import { runNext } from '../../src/core/worker.ts';
import { maxCallTimeoutMs } from '../../src/shared/gateway.ts';
import { RpcError } from '../../src/shared/rpc.ts';
import { event, fixture } from '../memory/fixtures.ts';
import { fakeGate, features, memoryFor, message } from './fixtures.ts';

type Prompt = Record<string, any>;
type Output = object | string | Error | ((prompt: Prompt) => object);

function group(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 20) });
  t.mock.method(console, 'warn', () => {});
  const memory = memoryFor(t);
  const prompts: Prompt[] = [];
  const script: Output[] = [];
  const gate = fakeGate({
    complete: async ({ prompt, timeoutMs }) => {
      prompts.push(JSON.parse(prompt));
      // A reply with several pages takes longer than other calls may.
      assert.equal(timeoutMs, prompts.at(-1)!.batch ? undefined : maxCallTimeoutMs);
      const next = script.shift();
      if (next === undefined) throw new Error('Unscripted model call');
      if (next instanceof Error) throw next;
      if (typeof next === 'string') return next;
      return JSON.stringify(typeof next === 'function' ? next(prompts.at(-1)!) : next);
    },
  });
  const adapter = { media: async () => Buffer.from(''), reply: async () => {} };
  const options = { memory, features, adapter, gate: () => gate };
  return {
    memory,
    prompts,
    script,
    run: (lane: 'background' | 'memory', ...outputs: Output[]) => {
      script.push(...outputs);
      return runNext(options, lane);
    },
    jobs: (kind: string) =>
      memory.jobs().counts.flatMap((row) => (row.kind === kind ? [[row.status, row.count]] : [])),
  };
}
const note = (text: string, id: number, extra: Partial<Note> = {}): Note => ({
  category: 'projects',
  title: 'Launch',
  text,
  sourceIds: ['message-' + id],
  status: 'confirmed',
  ...extra,
});
const write = (path: string, refs: string[], extra: object = {}) => ({
  op: 'write',
  path,
  about: 'About ' + path,
  facts: [{ text: 'Fact on ' + path, refs }],
  ...extra,
});

test('a batch becomes notes and then pages, and every refused step says why', async (t) => {
  const g = group(t);
  for (let i = 1; i <= 20; i++) g.memory.ingest(message(i, 'chat ' + i));
  g.memory.putPage({
    path: 'open.md',
    about: 'What is open',
    claims: [{ text: 'Book the venue', sourceIds: ['message-1'] }],
  });
  const found = (text: string, ref: string) => ({
    category: 'projects',
    title: 'Launch',
    text,
    sources: [ref],
    status: 'confirmed',
  });
  assert.ok(
    await g.run('memory', {
      notes: [found('Launch on Monday', 'm2'), found('Venue booked', 'm3'), found('Hi', 'm4')],
    }),
  );
  // The passes over notes and pages have a lane of their own and leave the background free.
  assert.equal(await g.run('background'), false);
  const long = 'x'.repeat(600);
  const facts = (count: number) =>
    Array.from({ length: count }, () => ({ text: long, refs: ['m1'] }));
  assert.ok(
    await g.run(
      'memory',
      'Let me think about this.',
      {
        steps: [
          { op: 'write', path: 'open.md', about: 'x', facts: facts(1) },
          { op: 'read', path: 'open.md' },
          { op: 'read', path: 'people/asha.md' },
          write('secrets/keys.md', ['m1']),
          write('projects/launch.md', ['m99']),
          write('projects/launch.md', ['m1'], { about: null }),
          write('projects/launch.md', ['m1'], { facts: facts(7) }),
          write('projects/launch.md', ['m1'], { notes: ['n9'] }),
        ],
        done: true,
      },
      ({ notes, pages }) => {
        const venue = notes.find((item: any) => item.text === 'Venue booked');
        assert.equal(pages[1].path, 'open.md');
        return {
          steps: [
            write('projects/launch.md', [...notes[0].refs, ...venue.refs], {
              notes: [notes[0].id, venue.id],
            }),
            { op: 'delete', path: 'open.md' },
          ],
          done: true,
        };
      },
      { skip: ['n3'], done: true },
    ),
  );
  const [first, second, third, fourth] = g.prompts.slice(1) as Prompt[];
  assert.equal(first!.now, '2026-12-20');
  assert.deepEqual(first!.index, [{ path: 'open.md', about: 'What is open' }]);
  assert.deepEqual(first!.pages, [{ path: 'index.md', size: 0, facts: [] }]);
  assert.equal(first!.operationsLeft, maxOperations);
  assert.doesNotMatch(JSON.stringify(g.prompts), /message-\d|event-\d/);
  assert.match(second!.results[0].error, /not the one JSON object/);
  assert.deepEqual(
    third!.results.map((item: any) => item.error?.replace(/^([^.]*)\..*/, '$1')),
    [
      'Read this page first and write it in a later reply',
      undefined,
      'There is no such page yet',
      'There can be no such page',
      'Unknown refs',
      'This page needs an "about" line',
      `This page would hold 4200 of ${maxPage} characters`,
      'Unknown notes, or taken in already',
    ],
  );
  // A path outside the folders costs nothing. Every other step counts.
  assert.equal(third!.operationsLeft, maxOperations - 7);
  assert.match(fourth!.results[0].error, /neither on a page nor skipped: n3$/);
  assert.equal(fourth!.notes.length, 1);

  assert.deepEqual(g.memory.pages(), [
    {
      path: 'projects/launch.md',
      about: 'About projects/launch.md',
      claims: [{ text: 'Fact on projects/launch.md', sourceIds: ['message-2', 'message-3'] }],
    },
  ]);
  assert.deepEqual(g.memory.looseNotes(), []);
  assert.equal(g.memory.notes().length, 3);
  assert.deepEqual(g.jobs('memory'), [['done', 1]]);
});

test('a pass ends after its operations, and what is left gets another only after progress', async (t) => {
  const g = group(t);
  for (let i = 1; i <= 20; i++) g.memory.ingest(message(i, 'chat ' + i));
  for (let i = 1; i <= notesPerPass + 2; i++) g.memory.putNote(note('Fact ' + i, 1));
  await g.run('memory', { notes: [] });
  const page = (i: number) => write(`projects/p${i}.md`, ['m1'], { notes: ['n' + (i + 1)] });
  await g.run('memory', {
    steps: Array.from({ length: maxOperations }, (_, i) => page(i)),
    done: true,
  });
  // One call used all operations, and 12 notes are left for another pass, which files none.
  assert.equal(g.prompts.length, 2);
  assert.equal(g.memory.pages().length, maxOperations);
  assert.equal(g.memory.unfiled(100).length, 12);
  assert.ok(
    await g.run('memory', ...Array.from({ length: maxOperations }, () => ({ done: true }))),
  );
  assert.equal(g.prompts.length, 2 + maxOperations);
  assert.equal(await g.run('memory'), false);

  // The index has a cap of its own.
  g.memory.putPage({
    path: 'index.md',
    about: '',
    claims: [{ text: 'y'.repeat(maxIndex - 750), sourceIds: ['message-1'] }],
  });
  for (let i = 21; i <= 40; i++) g.memory.ingest(message(i, 'chat'));
  await g.run('memory', { notes: [] });
  await g.run(
    'memory',
    { steps: [write('people/asha.md', ['m1'], { about: 'z'.repeat(120) })] },
    (prompt) => {
      assert.match(prompt.results[0].error, /^The index would hold 6\d+ of 6000 characters/);
      assert.ok(prompt.indexSize > maxIndex - 100);
      const lines = Object.fromEntries(prompt.index.map((page: any) => [page.path, 'P']));
      // Other lines can be shortened in one step. A write without a line keeps the one there is.
      return {
        steps: [
          { op: 'lines', lines: { 'people/ghost.md': 'x' } },
          { op: 'lines', lines },
          write('people/asha.md', ['m1'], { about: 'z'.repeat(120) }),
          write('people/asha.md', ['m1'], {
            about: undefined,
            facts: [{ text: 'New', refs: ['m1'] }],
          }),
        ],
      };
    },
    { skip: Array.from({ length: 12 }, (_, i) => 'n' + (i + 1)), done: true },
  );
  assert.match(g.prompts.at(-1)!.results[0].error, /Unknown pages/);
  assert.deepEqual(
    g.memory.pages().find((page) => page.path === 'people/asha.md'),
    {
      path: 'people/asha.md',
      about: 'z'.repeat(120),
      claims: [{ text: 'New', sourceIds: ['message-1'] }],
    },
  );
  assert.equal(g.memory.pages().find((page) => page.path === 'projects/p3.md')!.about, 'P');
  assert.equal(await g.run('memory'), false);
});

test('unreadable replies fail the job, and the pages written before stay', async (t) => {
  const g = group(t);
  for (let i = 1; i <= 20; i++) g.memory.ingest(message(i, 'chat ' + i));
  g.memory.putNotes([note('One', 1), note('Two', 2)]);
  await g.run('memory', { notes: [] });
  const bad = ['no', '{"steps":[]}', '{"steps":[{"op":"shell"}]}'];
  await g.run('memory', { steps: [write('open.md', ['m1'], { notes: ['n1'] })] }, ...bad);
  assert.match(g.prompts.at(-1)!.results[0].error, /Give a step, notes to skip or done/);
  assert.deepEqual(g.jobs('memory'), [['queued', 1]]);
  t.mock.timers.tick(20_000);
  await g.run('memory', (prompt) => {
    assert.deepEqual(
      prompt.notes.map((item: any) => item.text),
      ['Two'],
    );
    return { skip: ['n1'], done: true };
  });
  assert.equal(g.memory.pages().length, 1);
  assert.deepEqual(g.jobs('memory'), [['done', 1]]);
});

test('what rested on a deleted message is derived again from the messages that remain', async (t) => {
  const g = group(t);
  for (let i = 1; i <= 45; i++) g.memory.ingest(message(i, 'chat ' + i));
  for (let i = 0; i < 2; i++) await g.run('memory', { notes: [] });
  const both = note('Asha moved it to Monday', 1, { sourceIds: ['message-1', 'message-44'] });
  g.memory.putNotes([both]);
  g.memory.putPage(
    {
      path: 'projects/launch.md',
      about: 'The launch on Monday',
      claims: [
        { text: both.text, sourceIds: both.sourceIds },
        { text: 'It is in Leeds', sourceIds: ['message-3'] },
      ],
    },
    [1],
  );
  g.memory.ingest(message(50, '', { kind: 'delete', messageId: 'message-44' }));
  assert.deepEqual(g.memory.notes(), []);

  // The old message that remains is read again next to the latest ones, and only once.
  await g.run('memory', ({ batch }) => {
    assert.equal(batch[0].text, 'chat 1');
    assert.equal(batch.length, 21);
    return {
      notes: [
        {
          category: 'projects',
          title: 'Launch',
          text: 'Asha runs it',
          sources: ['m1'],
          status: 'confirmed',
        },
      ],
    };
  });
  assert.deepEqual(g.memory.revisits(20), []);
  await g.run(
    'memory',
    { steps: [{ op: 'read', path: 'projects/launch.md' }] },
    ({ index, pages }) => {
      assert.deepEqual(index, [{ path: 'projects/launch.md', about: null }]);
      const [kept] = pages[1].facts;
      assert.equal(pages[1].facts.length, 1);
      return {
        steps: [
          {
            op: 'write',
            path: 'projects/launch.md',
            about: 'The launch in Leeds',
            facts: [kept, { text: 'Asha runs it.', refs: ['m1'] }],
            notes: ['n1'],
          },
        ],
        done: true,
      };
    },
  );
  assert.deepEqual(g.memory.pages()[0]!.claims, [
    { text: 'It is in Leeds', sourceIds: ['message-3'] },
    { text: 'Asha runs it.', sourceIds: ['message-1'] },
  ]);

  // A page that only lost its line is worth a pass, without any new note.
  g.memory.ingest(message(51, '', { kind: 'delete', messageId: 'message-3' }));
  await g.run('memory', { notes: [] });
  assert.ok(await g.run('memory', { done: true }));
});

test('a pass stops when a message behind a page changes under it', async (t) => {
  const g = group(t);
  for (let i = 1; i <= 20; i++) g.memory.ingest(message(i, 'chat ' + i));
  g.memory.putNotes([note('One', 1)]);
  g.memory.putPage({
    path: 'people/asha.md',
    about: 'Asha',
    claims: [{ text: 'In Leeds', sourceIds: ['message-2'] }],
  });
  await g.run('memory', { notes: [] });
  await g.run('memory', () => {
    g.memory.ingest(message(30, 'In York', { kind: 'edit', messageId: 'message-2' }));
    return { steps: [write('open.md', ['m1'], { notes: ['n1'] })], done: true };
  });
  assert.deepEqual(g.memory.pages(), []);
  assert.deepEqual(g.jobs('memory'), [['queued', 1]]);
});

test('the backfill files every note from before there were pages, pass after pass, once it is asked for', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const { db, options, open, close } = fixture(t);
  // A group of the former version: 480 notes on 400 messages, two of them instructions.
  for (let i = 1; i <= 400; i++) db.ingest(event(i, { text: 'message ' + i }));
  for (let job; (job = db.claim());) db.finish(job);
  close();
  const raw = new DatabaseSync(join(options.dataDir, 'memory.sqlite'));
  raw.exec('DROP TABLE preferences; DROP TABLE pages; DROP TABLE revisit');
  raw.exec('ALTER TABLE notes DROP COLUMN state');
  const add = raw.prepare(
    "INSERT INTO notes(category,title,text,status,sources) VALUES(?,?,?,'confirmed',?)",
  );
  const cite = raw.prepare(
    'INSERT INTO citations(note,source) SELECT ?,id FROM events WHERE message_id=?',
  );
  for (let i = 1; i <= 480; i++) {
    const category = i > 478 ? 'instructions' : ['people', 'projects', 'decisions', 'open'][i % 4]!;
    const source = 'm' + (1 + (i % 400));
    cite.run(
      add.run(category, 'Note ' + i, 'text ' + i, JSON.stringify([source])).lastInsertRowid,
      source,
    );
  }
  raw.close();

  const memory = open();
  assert.equal(memory.notes().length, 478);
  assert.deepEqual(
    memory
      .pastPreferences('persona')
      .slice(0, 2)
      .map((entry) => [entry.text, entry.askedBy!.messageId]),
    [
      ['Note 480: text 480', 'm81'],
      ['Note 479: text 479', 'm80'],
    ],
  );
  // The newest are in view of an answer. No pass starts by itself.
  assert.equal(memory.looseNotes().length, 20);
  let calls = 0;
  const gate = fakeGate({
    complete: async ({ prompt }) => {
      const data = JSON.parse(prompt);
      if (data.batch) return '{"notes":[]}';
      calls++;
      const path = `projects/part-${data.index.length + 1}.md`;
      const { notes } = data;
      return JSON.stringify({
        steps: [
          {
            op: 'write',
            path,
            about: 'Part',
            facts: notes.map((item: any) => ({ text: item.text, refs: item.refs })),
            notes: notes.map((item: any) => item.id),
          },
        ],
        done: true,
      });
    },
  });
  const adapter = { media: async () => Buffer.from(''), reply: async () => {} };
  const run = () => runNext({ memory, features, adapter, gate: () => gate });
  for (let i = 401; i <= 420; i++) memory.ingest(event(i));
  while (await run());
  assert.equal(calls, 0);
  assert.deepEqual(memory.buildPages(false), { notes: 478, queued: false });
  assert.equal(await run(), false);

  assert.deepEqual(memory.buildPages(true), { notes: 478, queued: true });
  while (await run());
  assert.equal(calls, Math.ceil(478 / notesPerPass));
  assert.deepEqual(memory.buildPages(true), { notes: 0, queued: false });
  assert.equal(memory.pages().flatMap((page) => page.claims).length, 478);
  assert.equal(memory.notes().length, 478);
  assert.deepEqual(memory.looseNotes(), []);
});

test('a page is replaced only once its text was shown, and a long note is shown whole', async (t) => {
  const g = group(t);
  for (let i = 1; i <= 20; i++) g.memory.ingest(message(i, 'chat ' + i));
  const long = 'x'.repeat(900) + ' only if funded.';
  g.memory.putNotes([note(long, 1)]);
  g.memory.putPage({
    path: 'open.md',
    about: 'What is open',
    claims: [{ text: 'Asha books the venue', sourceIds: ['message-2'] }],
  });
  await g.run('memory', { notes: [] });
  const change = write('open.md', ['m1'], { notes: ['n1'] });
  await g.run(
    'memory',
    { steps: [{ op: 'read', path: 'open.md' }, change], done: true },
    ({ results, pages, notes }) => {
      assert.match(results[1].error, /in a later reply/);
      assert.equal(pages[1].facts[0].text, 'Asha books the venue');
      assert.equal(notes[0].text, long);
      return { steps: [change], done: true };
    },
  );
  assert.equal(g.memory.pages()[0]!.claims[0]!.text, 'Fact on open.md');
});

test('memory work survives an edit or a deletion of the message its job hangs on', async (t) => {
  const g = group(t);
  for (let i = 1; i <= 3; i++) g.memory.ingest(message(i, 'chat ' + i));
  g.memory.putNotes([note('One', 1)]);
  assert.ok(g.memory.buildPages(true).queued);
  g.memory.ingest(message(4, 'chat 3!', { kind: 'edit', messageId: 'message-3' }));
  g.memory.ingest(message(5, '', { kind: 'delete', messageId: 'message-3' }));
  assert.deepEqual(g.jobs('memory'), []);
  assert.ok(await g.run('memory', { notes: [] }));
  assert.ok(await g.run('memory', { skip: ['n1'], done: true }));
  assert.equal(await g.run('memory'), false);
});

test('a pass goes on after a reply that was cut off, and says to write less', async (t) => {
  const g = group(t);
  for (let i = 1; i <= 20; i++) g.memory.ingest(message(i, 'chat ' + i));
  g.memory.putNotes([note('One', 1)]);
  await g.run('memory', { notes: [] });
  const lost = new RpcError(502);
  const read = { steps: [{ op: 'read', path: 'open.md' }] };
  await g.run('memory', lost, lost, read, lost, lost, (prompt) => {
    assert.match(prompt.results[0].error, /cut off\. Write fewer pages/);
    return { steps: [write('open.md', ['m1'], { notes: ['n1'] })], done: true };
  });
  assert.equal(g.memory.pages().length, 1);
  assert.deepEqual(g.jobs('memory'), [['done', 1]]);
});

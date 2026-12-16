import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { draft, type DraftTrace } from '../../src/core/answer.ts';
import { openReader, type Job } from '../../src/core/memory/index.ts';
import { event, fixture, pdf, tag } from '../memory/fixtures.ts';
import { fakeGate, features, memoryFor, message, question } from './fixtures.ts';

test('a stopped store supports group-bound retrieval without recovery or note projection', (t) => {
  const { db, close, options } = fixture(t, { embeddings: true, embeddingModel: 'first' });
  db.ingest(event(1, { text: 'Schedule', attachments: [pdf], ...tag }));
  const attachment = db.claim('background')!;
  db.enrich(attachment, 'Monday', 'page 1');
  db.finish(attachment);
  const embed = db.claim('background')!;
  db.setEmbedding(embed, [1, 0]);
  db.finish(embed);
  db.putNote({
    category: 'decisions',
    title: 'Release',
    text: 'Monday',
    status: 'confirmed',
    sourceIds: ['m1'],
  });
  assert.ok(db.claim('reply')); // A writer would recover this interrupted job.
  const passage = db.get('m1');
  const notes = db.notes();
  close();

  const file = join(options.dataDir, 'memory.sqlite');
  const projection = join(options.dataDir, 'notes', 'decisions.md');
  rmSync(projection);
  const before = readFileSync(file);
  assert.throws(() => openReader(file + '.missing', 'group'));
  assert.equal(existsSync(file + '.missing'), false);
  assert.throws(() => openReader(file, 'other'), /different group/);
  const reader = openReader(file, 'group', 'first');
  try {
    assert.deepEqual(reader.get('m1'), passage);
    assert.deepEqual(reader.recent(1), [passage]);
    assert.deepEqual(reader.search('Monday'), [passage]);
    assert.deepEqual(reader.search('', [1, 0]), [passage]);
    assert.deepEqual(reader.notes(), notes);
  } finally {
    reader.close();
  }
  const other = openReader(file, 'group', 'second');
  try {
    assert.deepEqual(other.search('', [1, 0]), []);
  } finally {
    other.close();
  }
  assert.deepEqual(readFileSync(file), before);
  assert.equal(existsSync(projection), false);
});

test('draft accepts a virtual question and traces only projected evidence and accepted citations', async (t) => {
  const { db, close, options } = fixture(t, { groupId: 'unit-test', pages: false });
  const url = 'https://example.org/private?token=CANARY';
  db.ingest(message(1, 'Release @123456789 ' + url, { attachments: [pdf] }));
  const attachment = db.claim()!;
  db.enrich(attachment, 'Monday ' + url, 'page 1');
  db.finish(attachment);
  close();
  const reader = openReader(join(options.dataDir, 'memory.sqlite'), options.groupId);
  const event = message(2, 'remember this: virtual question', { quotedId: 'message-1' });
  const job: Job = { id: 0, kind: 'reply', event, attempts: 0, generation: 0 };
  const current = { event, derived: [], pending: 0, failed: 0 };
  const trace: DraftTrace = { citations: [], messages: [], calls: [] };
  const actions = [
    { action: 'search_group', query: 'Monday' },
    { action: 'lookup_notes', query: 'member-0123456789 @123456789 ' + url },
    { action: 'answer', text: 'Wrong [u99]', sources: ['m1'] },
    { action: 'answer', text: 'Monday.', sources: ['m2', 'm2'] },
  ];
  try {
    const reply = await draft(
      {
        get: (id) => (id === event.messageId ? current : reader.get(id)),
        recent: reader.recent.bind(reader),
        search: (query) => [current, ...reader.search(query)],
        notes: reader.notes.bind(reader),
        current: () => true,
        observe: () => {},
      },
      job,
      fakeGate({ complete: async () => JSON.stringify(actions.shift()) }),
      features,
      trace,
    );
    assert.equal(reply, 'Monday.\n\n[m2] 2026-11-22 00:01 UTC · Release @member [link]');
    assert.deepEqual(trace.citations, ['[m2] 2026-11-22 00:01 UTC · Release @member [link]']);
    assert.deepEqual(
      trace.messages,
      ['quoted', 'recent', 'search'].map((source) => ({
        source,
        ref: 'm2',
        time: '2026-11-22T00:01:00.000Z',
        text: 'Release @member [u1]\nMonday [link]',
      })),
    );
    assert.deepEqual(trace.calls, [
      { name: 'search_group', detail: 'Monday' },
      { name: 'lookup_notes', detail: 'a group member @member [link]' },
    ]);
    assert.deepEqual(reader.notes(), []);
    assert.equal(reader.get(event.messageId), undefined);
  } finally {
    reader.close();
  }
});

test('draft traces dispatched web actions and the citations retained after a link retry', async (t) => {
  const memory = memoryFor(t);
  memory.ingest(message(1, 'Monday.'));
  memory.ingest(question(2, '@123456789 search for release schedule'));
  const trace: DraftTrace = { citations: [], messages: [], calls: [] };
  const actions = [
    { action: 'search_web' },
    { action: 'search_web' },
    { action: 'read_page', url: '[u1]' },
    { action: 'answer', text: 'According to README.md', sources: ['m1'] },
    { action: 'answer', text: 'Monday per README.md', sources: ['m2'] },
  ];
  const gate = fakeGate({
    search: async () => [{ url: 'https://example.org/CANARY', excerpts: [] }],
    read: async () => 'Monday.',
    complete: async ({ role }) => (role === 'quick' ? 'Monday.' : JSON.stringify(actions.shift())),
  });
  const reply = await draft(memory, memory.claim()!, gate, features, trace);
  assert.deepEqual(trace.calls, [
    { name: 'search_web', detail: 'release schedule' },
    { name: 'read_page', detail: '[u1]' },
  ]);
  assert.deepEqual(trace.citations, ['[m2] 2026-11-22 00:01 UTC · Monday.']);
  assert.equal(reply, 'Monday per [link]\n\n' + trace.citations[0]);
});

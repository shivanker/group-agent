import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Note } from '../../src/core/memory/index.ts';
import { event, fixture } from './fixtures.ts';

const proposal: Note = {
  category: 'decisions',
  title: 'Release day',
  text: 'Friday',
  sourceIds: ['m1'],
  status: 'proposed',
};
const commitment: Note = { ...proposal, text: 'Monday', sourceIds: ['m2'], status: 'confirmed' };

test('competing claims remain visible and status updates change just the cited claim', (t) => {
  const { db, open } = fixture(t);
  db.ingest(event(1, { text: 'How about Friday?' }));
  db.ingest(event(2, { text: 'We settled on Monday.' }));
  db.putNote(proposal);
  db.putNote(commitment);
  db.putNote({ ...commitment, sourceIds: ['m2', 'm2'] });
  assert.deepEqual(db.notes(), [commitment, proposal]);
  // A note is dated by the newest message it cites.
  db.putNote({ ...commitment, title: 'Both', sourceIds: ['m1', 'm2'] });
  assert.deepEqual(
    db.datedNotes().map((note) => [note.title, note.time]),
    [
      ['Both', 2000],
      ['Release day', 2000],
      ['Release day', 1000],
    ],
  );
  const superseded = { ...proposal, status: 'superseded' } as const;
  db.putNote(superseded);
  assert.deepEqual(open().notes().slice(1), [commitment, superseded]);
});

test('a failed replacement rolls back the preceding note status change', (t) => {
  const { db, open } = fixture(t);
  db.ingest(event(1));
  db.putNote(proposal);
  assert.throws(() => db.putNotes([{ ...proposal, status: 'superseded' }, commitment]), /source/);
  assert.deepEqual(open().notes(), [proposal]);
});

test('all citations must exist and editing any source removes dependent claims immediately', (t) => {
  const { db, open, options } = fixture(t);
  db.ingest(event(1));
  db.ingest(event(2));
  db.putNote(commitment);
  assert.throws(() => db.putNote({ ...proposal, sourceIds: [] }));
  assert.throws(() => db.putNote({ ...proposal, sourceIds: ['m1', 'bogus'] }), /source/);
  assert.throws(() => db.putNote({ ...proposal, category: '../outside' as Note['category'] }));
  assert.deepEqual(db.notes(), [commitment]);
  db.putNote({ ...proposal, sourceIds: ['m2', 'm1'] });
  db.putNote({ ...proposal, sourceIds: ['m1', 'm2'] });
  assert.equal(db.notes().length, 2);
  const page = () => readFileSync(join(options.dataDir, 'notes', 'decisions.md'), 'utf8');
  assert.match(page(), /Friday/);
  db.ingest(event(3, { messageId: 'm1', kind: 'edit', text: 'revised' }));
  assert.deepEqual(db.notes(), [commitment]);
  assert.doesNotMatch(page(), /Friday/);
  const consolidation = db.claim()!;
  assert.equal(consolidation.kind, 'consolidate');
  db.observe(consolidation, db.get('m2')!.event);
  db.ingest(event(4, { messageId: 'm2', kind: 'delete' }));
  assert.ok(!db.current(consolidation));
  assert.doesNotMatch(page(), /Monday/);
  assert.throws(() => db.putNote(commitment), /source/);
  assert.deepEqual(open().notes(), []);
});

test('private Markdown files include literal titles, body, status and sources and rebuild on open', (t) => {
  const { options, db, open } = fixture(t);
  const dir = join(options.dataDir, 'notes');
  const file = join(dir, 'instructions.md');
  assert.deepEqual(readdirSync(dir).sort(), [
    'decisions.md',
    'instructions.md',
    'open.md',
    'people.md',
    'projects.md',
  ]);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  db.ingest(event(1));
  const note: Note = {
    ...proposal,
    category: 'instructions',
    title: 'A `name`\n# title',
    text: 'First\n\n![image](https://example.org)\n<div>',
  };
  db.putNote(note);
  const content = readFileSync(file, 'utf8');
  assert.match(content, /proposed/);
  assert.match(content, /Sources: .*m1/);
  assert.match(content, /\n    !\[image\]/);
  assert.match(content, /\n    <div>/);
  assert.doesNotMatch(content, /\n# title/);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  writeFileSync(file, 'wrong');
  writeFileSync(file + '.tmp', 'interrupted');
  assert.deepEqual(open().notes(), [note]);
  assert.equal(readFileSync(file, 'utf8'), content);
});

test('an interrupted projection never exposes stale claims through SQLite and replay repairs the file', (t) => {
  const { options, db } = fixture(t);
  const file = join(options.dataDir, 'notes', 'decisions.md');
  db.ingest(event(1));
  db.putNote(proposal);
  mkdirSync(file + '.tmp');
  const deletion = event(2, { kind: 'delete', messageId: 'm1' });
  assert.throws(() => db.ingest(deletion), /directory/);
  assert.deepEqual(db.notes(), []);
  assert.equal(db.get('m1'), undefined);
  rmSync(file + '.tmp', { recursive: true });
  assert.equal(db.ingest(deletion), false);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /Friday/);
});

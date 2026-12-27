import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { Note, Page } from '../../src/core/memory/index.ts';
import { indexSize, pagePath } from '../../src/core/memory/pages.ts';
import { event, fixture } from './fixtures.ts';

const launch: Page = {
  path: 'projects/launch.md',
  about: 'The launch, planned for Monday',
  claims: [
    { text: 'Asha owns it.', sourceIds: ['m1'] },
    { text: 'It is on Monday.', sourceIds: ['m1', 'm2'] },
    { text: 'The venue is booked.', sourceIds: ['m3'] },
  ],
};
const note = (text: string, ...sourceIds: string[]): Note => ({
  category: 'projects',
  title: 'Launch',
  text,
  sourceIds,
  status: 'confirmed',
});

test('page paths keep to the fixed folders in one spelling', () => {
  for (const [given, path] of [
    ['index.md', 'index.md'],
    [' Decisions.md', 'decisions.md'],
    ['people/Zoë.md', 'people/zoë.md'],
    ['people/zoe\u0308.md', 'people/zoë.md'],
    ['people/member-0123456789.md', 'people/member-0123456789.md'],
    ['projects/वेबसाइट.md', 'projects/वेबसाइट.md'],
  ])
    assert.equal(pagePath(given!), path);
  for (const bad of [
    'notes.md',
    'people.md',
    'people/.md',
    'people/../open.md',
    'people/a/b.md',
    '/etc/passwd',
    'people/a.txt',
    'other/a.md',
    'people/a\n.md',
    `people/${'x'.repeat(51)}.md`,
  ])
    assert.equal(pagePath(bad), undefined, bad);
});

test('a lost message takes every fact it supported off the pages, and other notes on them are filed again', (t) => {
  const { db, open, options } = fixture(t);
  const file = (path: string) => join(options.dataDir, 'memory', path);
  for (let i = 1; i <= 4; i++) db.ingest(event(i, { text: 'message ' + i }));
  db.putNotes([note('Asha owns it', 'm1'), note('Monday', 'm2'), note('Venue', 'm3')]);
  assert.equal(db.looseNotes().length, 3);
  const ids = [1, 2, 3];
  db.putPage({ path: 'index.md', about: '', claims: [{ text: 'A band.', sourceIds: ['m4'] }] });
  db.putPage(launch, ids);
  assert.deepEqual(db.looseNotes(), []);
  assert.equal(db.notes().length, 3);
  assert.deepEqual(
    db.pages().map((page) => page.path),
    ['index.md', launch.path],
  );
  assert.equal(indexSize(db.pages()), 'A band.'.length + (launch.path + launch.about).length);
  assert.match(readFileSync(file('index.md'), 'utf8'), /A band[^]*\(projects\/launch\.md\) `The l/);
  assert.match(readFileSync(file(launch.path), 'utf8'), /Monday\.` \(`m1`, `m2`\)/);
  assert.equal(statSync(file(launch.path)).mode & 0o777, 0o600);
  assert.equal(statSync(file('projects')).mode & 0o777, 0o700);
  assert.throws(
    () => db.putPage({ ...launch, claims: [{ text: 'x', sourceIds: ['m9'] }] }),
    /source/,
  );

  db.ingest(event(5, { kind: 'delete', messageId: 'm1' }));
  const [, page] = db.pages();
  assert.deepEqual(page!.claims, [launch.claims[2]]);
  // Its line could still repeat what the message said, so it goes as well.
  assert.equal(page!.about, '');
  assert.doesNotMatch(readFileSync(file(launch.path), 'utf8'), /Monday|Asha/);
  assert.doesNotMatch(readFileSync(file('index.md'), 'utf8'), /Monday/);
  // What the other message says by itself has to come back to the page.
  assert.deepEqual(
    db.looseNotes().map((item) => item.text),
    ['Monday'],
  );
  assert.equal(db.claim('background')!.kind, 'consolidate');

  // An edit counts like a deletion, and a page with nothing left is gone.
  db.ingest(event(6, { kind: 'edit', messageId: 'm3', text: 'The venue fell through.' }));
  assert.deepEqual(
    db.pages().map((item) => item.path),
    ['index.md'],
  );
  assert.ok(!existsSync(file(launch.path)));

  // The copy on disk is rebuilt when the store opens, and strange files in it go.
  writeFileSync(file('index.md'), 'wrong');
  writeFileSync(file('people/ghost.md'), 'wrong');
  const pages = open().pages();
  assert.equal(pages.length, 1);
  assert.match(readFileSync(file('index.md'), 'utf8'), /A band/);
  assert.ok(!existsSync(file('people/ghost.md')));
});

test('a job that saw the index starts over when a message behind any page changes', (t) => {
  const { db } = fixture(t);
  for (let i = 1; i <= 20; i++) db.ingest(event(i));
  db.putPage(launch);
  const job = db.claim()!;
  db.observePages(job);
  assert.ok(db.current(job));
  db.ingest(event(21, { kind: 'delete', messageId: 'm3' }));
  assert.ok(!db.current(job));
});

test('notes from before there were pages stay in view, and a new status brings a note back', (t) => {
  const { db, options, open, close } = fixture(t);
  db.ingest(event(1));
  db.putNote(note('Friday', 'm1'));
  close();
  const raw = new DatabaseSync(join(options.dataDir, 'memory.sqlite'));
  raw.exec('ALTER TABLE notes DROP COLUMN state');
  raw.close();
  const resumed = open();
  assert.equal(resumed.looseNotes()[0]!.text, 'Friday');
  resumed.putNote(note('Monday', 'm1'));
  resumed.putPage({ ...launch, claims: [launch.claims[0]!] }, [1, 2]);
  assert.deepEqual(resumed.looseNotes(), []);
  // Saving the same note again changes nothing. Another status does.
  resumed.putNote(note('Monday', 'm1'));
  assert.deepEqual(resumed.looseNotes(), []);
  resumed.putNote({ ...note('Monday', 'm1'), status: 'proposed' });
  assert.equal(resumed.looseNotes().length, 1);
});

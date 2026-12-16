import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Memory } from '../../src/core/memory/index.ts';
import { event, fixture, pdf, tag } from './fixtures.ts';

test('direct tags only keeps text local and schedules only the tag and its own media', (t) => {
  const { db } = fixture(t, { directTagsOnly: true, embeddings: true, fetchImportedLinks: true });
  const content = { text: 'See https://example.org', attachments: [pdf] };
  for (let n = 1; n <= 20; n++) db.ingest(event(n, content));
  db.ingest(event(21, { ...content, ...tag, origin: 'history' }));
  db.ingest(event(22, { ...content, ...tag, forwarded: true }));
  db.ingest(event(23, { ...content, ...tag, fromMe: true }));
  db.ingest(event(24, { ...content, quotedId: 'm21' }));
  db.ingest(event(25, { ...content, ...tag, replyHandle: undefined }));
  assert.equal(db.get('m21')?.event.text, content.text);
  assert.deepEqual(db.jobs().counts, []);
  db.ingest(event(26, { ...content, ...tag, quotedId: 'm21', timestamp: Date.now() }));
  assert.equal(db.claim('reply'), undefined);
  const media = db.claim('background')!;
  assert.equal(media.kind, 'attachment');
  assert.equal(media.event.messageId, 'm26');
  db.finish(media);
  const reply = db.claim()!;
  assert.equal(reply.kind, 'reply');
  assert.equal(reply.event.messageId, 'm26');
  db.finish(reply);
  assert.equal(db.claim(), undefined);
});

test('switching to direct tags only suppresses backlog, interrupted jobs and operator retries', (t) => {
  const { db, options, open } = fixture(t, { embeddings: true });
  for (let n = 1; n <= 20; n++)
    db.ingest(event(n, { text: 'https://example.org', attachments: [pdf] }));
  db.fail(db.claim()!, 'timeout', false);
  assert.ok(db.claim());
  assert.equal(db.jobs().retryable, 1);
  db.ingest(event(21, { ...tag, timestamp: Date.now(), attachments: [pdf] }));
  options.directTagsOnly = true;
  const restarted = open();
  assert.equal(restarted.retryFailed({ commit: true }).retried, 0);
  const media = restarted.claim()!;
  assert.equal(media.event.messageId, 'm21');
  assert.equal(media.kind, 'attachment');
  restarted.finish(media);
  assert.equal(restarted.claim()?.kind, 'reply');
  assert.equal(restarted.claim(), undefined);
});

test('one private store per group, one worker, resumable claims and no duplicate replies', (t) => {
  const { db, options, open, close } = fixture(t);
  assert.throws(() => db.ingest(event(1, { groupId: 'wrong' })), /group/);
  const message = event(1, tag);
  assert.ok(db.ingest(message));
  assert.equal(db.ingest(message), false);
  assert.equal(db.ingest({ ...message, eventId: 'another' }), false);
  const job = db.claim()!;
  assert.equal(job.kind, 'reply');
  assert.throws(() => new Memory(options), /locked/);
  assert.ok(db.current(job));
  close();
  assert.equal(statSync(join(options.dataDir, 'memory.sqlite')).mode & 0o777, 0o600);
  assert.throws(() => new Memory({ ...options, groupId: 'wrong' }), /group/);
  const restarted = open();
  const resumed = restarted.claim()!;
  assert.deepEqual(resumed, { ...job, attempts: 2 });
  restarted.fail(job, 'stale', false);
  restarted.finish(job);
  assert.ok(restarted.current(resumed));
  restarted.finish(resumed);
  assert.equal(restarted.current(resumed), false);
  assert.equal(open().claim(), undefined);
});

test('a job insertion error rolls back the event and all earlier work', (t) => {
  const { options, open, close } = fixture(t);
  const file = join(options.dataDir, 'memory.sqlite');
  close();
  const raw = new DatabaseSync(file);
  raw.exec(`CREATE TRIGGER reject BEFORE INSERT ON jobs WHEN NEW.kind='links'
    BEGIN SELECT RAISE(ABORT,'no links'); END`);
  raw.close();
  const db = open();
  assert.throws(() => db.ingest(event(1, { ...tag, text: 'https://example.org' })), /no links/);
  assert.deepEqual(db.recent(10), []);
  assert.equal(db.claim(), undefined);
  assert.ok(db.ingest(event(1, tag)));
});

test('only eligible live tags get priority, and historical links require opt-in', (t) => {
  const { db } = fixture(t);
  db.ingest(event(1, { text: 'http://example.org and HTTPS://example.org' }));
  const variants: Partial<ReturnType<typeof event>>[] = [
    { origin: 'history' },
    { origin: 'import' },
    { fromMe: true },
    { forwarded: true },
    { mentions: [] },
    { mentionsSelf: false },
    { replyHandle: undefined },
    { kind: 'edit' },
  ];
  variants.forEach((variant, i) =>
    db.ingest(
      event(2 + i, {
        ...tag,
        ...variant,
        text: 'origin' in variant ? 'https://example.org' : '',
      }),
    ),
  );
  db.ingest(event(11, tag));
  assert.equal(db.claim()?.event.messageId, 'm11');
  assert.equal(db.claim()?.url, 'http://example.org');
  assert.equal(db.claim()?.url, 'HTTPS://example.org');
  assert.equal(db.claim(), undefined);
  const enabled = fixture(t, { fetchImportedLinks: true }).db;
  enabled.ingest(event(1, { ...tag, origin: 'import', text: 'https://example.org' }));
  assert.equal(enabled.claim()?.kind, 'links');
  assert.equal(enabled.claim(), undefined);
});

test('delayed bounded retries block only their own embedding, with durable item status', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { db, open } = fixture(t, { embeddings: true });
  const image = { ...pdf, handle: 'i'.repeat(24), kind: 'image', mime: 'image/png' } as const;
  db.ingest(event(1, { attachments: [pdf, image], text: 'https://example.org' }));
  const first = db.claim()!;
  assert.deepEqual(first.attachment, pdf);
  db.fail(first, 'temporary', true);
  const second = db.claim()!;
  assert.deepEqual(second.attachment, image);
  db.enrich(second, 'poster', 'vision');
  db.enrich(second, 'poster', 'vision');
  db.finish(second);
  const links = db.claim()!;
  db.fail(links, 'permanent', false);
  assert.equal(db.claim(), undefined);
  assert.equal(db.get('m1')?.pending, 1);
  assert.equal(db.get('m1')?.failed, 1);
  db.ingest(event(2, { text: 'ready' }));
  const other = db.claim()!;
  assert.equal(other.event.messageId, 'm2');
  db.finish(other);
  const again = open();
  assert.equal(again.claim(), undefined);
  for (const attempt of [2, 3]) {
    t.mock.timers.tick(15_000 * 4 ** (attempt - 2));
    const retry = again.claim()!;
    assert.deepEqual(retry, { ...first, attempts: attempt });
    again.enrich(first, 'stale', 'stale');
    again.fail(retry, 'still failing', true);
    if (attempt === 2) assert.equal(again.claim(), undefined);
  }
  const embed = again.claim()!;
  assert.equal(embed.kind, 'embed');
  again.finish(embed);
  assert.equal(again.claim(), undefined);
  const passage = open().get('m1')!;
  assert.equal(passage.failed, 2);
  assert.equal(passage.pending, 0);
  assert.deepEqual(passage.derived, [{ text: 'poster', path: 'vision' }]);
});

test('edits cancel stale work and preserve revisions, deletion wins even before arrival', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { db, open, close, options } = fixture(t);
  db.ingest(event(1, { attachments: [pdf], text: 'before' }));
  const first = db.claim()!;
  db.ingest(event(2, tag));
  const reply = db.claim()!;
  db.observe(reply, first.event);
  db.ingest(event(5, { kind: 'edit', messageId: 'm1', text: 'after', attachments: [pdf] }));
  assert.ok(!db.current(first) && !db.current(reply));
  db.enrich(first, 'old', 'ocr');
  db.finish(first);
  t.mock.timers.tick(1000);
  const renewed = db.claim()!;
  assert.equal(renewed.attempts, 1);
  assert.equal(renewed.generation, reply.generation + 1);
  assert.ok(!db.current(reply));
  const second = db.claim()!;
  assert.equal(second.event.text, 'after');
  db.ingest(event(4, { kind: 'edit', messageId: 'm1', text: 'late' }));
  assert.ok(db.current(second));
  assert.deepEqual(db.get('m1')?.derived, []);
  db.ingest(event(6, { kind: 'delete', messageId: 'm1' }));
  assert.ok(!db.current(second));
  db.ingest(event(7, { kind: 'edit', messageId: 'm1', text: 'zombie' }));
  db.ingest(event(8, { kind: 'delete', messageId: 'm9' }));
  db.ingest(event(9, tag));
  assert.equal(db.get('m1'), undefined);
  assert.equal(db.get('m9'), undefined);
  close();
  const raw = new DatabaseSync(join(options.dataDir, 'memory.sqlite'), { readOnly: true });
  assert.equal(raw.prepare("SELECT count(*) AS n FROM events WHERE message_id='m1'").get()?.n, 5);
  raw.close();
  const resumed = open();
  assert.deepEqual(
    resumed.recent(20).map((p) => p.event.messageId),
    ['m2'],
  );
  assert.equal(resumed.get('m1'), undefined);
});

test('out-of-order edits have a stable winner and imports flag nearby non-import originals', (t) => {
  for (const order of [
    ['A', 'B'],
    ['B', 'A'],
  ]) {
    const { db } = fixture(t);
    for (const eventId of order) db.ingest(event(1, { kind: 'edit', eventId, text: eventId }));
    db.ingest(event(1, { text: 'Hello  there', origin: 'history' }));
    assert.equal(db.get('m1')?.event.text, 'B');
    assert.ok(db.overlaps(61_000, 'Hello\nthere'));
    assert.ok(!db.overlaps(61_001, 'Hello there'));
    db.ingest(event(2, { text: 'old', origin: 'import' }));
    assert.ok(!db.overlaps(2000, 'old'));
  }
});

test('periodic consolidation survives restarts and counts distinct messages', (t) => {
  const { db, open } = fixture(t);
  for (let i = 1; i < 20; i++) {
    db.ingest(event(i));
    db.ingest(event(i));
  }
  assert.equal(db.claim(), undefined);
  const resumed = open();
  resumed.ingest(event(20));
  assert.equal(resumed.claim()?.kind, 'consolidate');
  assert.equal(resumed.claim(), undefined);
});

test('a rejected second opener cannot release the first worker lock to another process', (t) => {
  const { options } = fixture(t);
  assert.throws(() => new Memory(options), /locked/);
  const probe = `
    import { DatabaseSync } from 'node:sqlite';
    import assert from 'node:assert/strict';
    const db = new DatabaseSync(process.argv[1]);
    assert.throws(() => db.exec('BEGIN IMMEDIATE'), /locked/);
    db.close();
  `;
  const worker = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', probe, join(options.dataDir, 'memory.sqlite')],
    { encoding: 'utf8' },
  );
  assert.equal(worker.status, 0, worker.stderr);
});

test('restart honors disabled historical fetches and embeddings, even if previously claimed', (t) => {
  const { db, options, open } = fixture(t, { embeddings: true, fetchImportedLinks: true });
  db.ingest(event(1, { origin: 'import', text: 'https://example.org' }));
  assert.equal(db.claim()?.kind, 'links');
  db.ingest(event(2, { text: 'https://example.org' }));
  options.embeddings = false;
  options.fetchImportedLinks = false;
  const resumed = open();
  const live = resumed.claim()!;
  assert.equal(live.event.messageId, 'm2');
  resumed.finish(live);
  assert.equal(resumed.claim(), undefined);
  assert.equal(resumed.get('m1')?.pending, 0);
});

test('a crash between durable result and finish does not repeat provider work', (t) => {
  const { db, open } = fixture(t, { embeddings: true });
  db.ingest(event(1, { attachments: [pdf] }));
  db.enrich(db.claim()!, 'schedule', 'vision');
  const resumed = open();
  const embed = resumed.claim()!;
  assert.equal(embed.kind, 'embed');
  resumed.setEmbedding(embed, [1, 0]);
  const again = open();
  assert.equal(again.claim(), undefined);
  assert.equal(again.search('', [1, 0])[0]?.derived[0]?.text, 'schedule');
});

test('each distinct posted URL has independent status, while disabled reads and our own replies stay silent', (t) => {
  const { db } = fixture(t);
  const text = 'https://example.org/a https://example.org/b https://example.org/a';
  db.ingest(event(1, { text }));
  assert.equal(db.get('m1')?.pending, 2);
  const first = db.claim()!;
  db.enrich(first, 'Monday', 'page 1');
  db.finish(first);
  db.fail(db.claim()!, 'unavailable', false);
  assert.equal(db.get('m1')?.failed, 1);
  assert.equal(db.search('Monday')[0]?.event.messageId, 'm1');
  db.ingest(event(2, { text, fromMe: true }));
  assert.equal(db.claim(), undefined);
  const disabled = fixture(t, { pages: false }).db;
  disabled.ingest(event(3, { text }));
  assert.equal(disabled.claim(), undefined);
});
test('a backlog yields independent consolidation windows', (t) => {
  const { db } = fixture(t);
  for (let n = 1; n <= 40; n++) db.ingest(event(n));
  assert.ok(db.seen('e20'));
  assert.equal(db.seen('e41'), false);
  assert.equal(db.through(db.claim()!.event.eventId, 20)[0]?.event.messageId, 'm1');
  assert.equal(db.through(db.claim()!.event.eventId, 20)[0]?.event.messageId, 'm21');
});

test('waiting for own and quoted evidence leaves other tags runnable until the deadline', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 100_000 });
  const { db, open } = fixture(t);
  const time = { timestamp: Date.now() };
  db.ingest(event(1, { ...time, ...tag, attachments: [pdf] }));
  db.ingest(event(2, { ...time, text: 'https://example.org' }));
  db.ingest(event(3, { ...time, ...tag, quotedId: 'm2' }));
  db.ingest(event(4, { ...time, ...tag }));
  const separate = db.claim('reply')!;
  assert.equal(separate.event.messageId, 'm4');
  db.finish(separate);
  assert.equal(db.claim('reply'), undefined);
  const job = db.claim('background')!;
  db.enrich(job, 'The file confirms Monday.', 'pdf');
  db.finish(job);
  const ready = db.claim('reply')!;
  assert.equal(ready.event.messageId, 'm1');
  assert.equal(ready.attempts, 1);
  db.finish(ready);
  const resumed = open();
  t.mock.timers.tick(89_999);
  assert.equal(resumed.claim('reply'), undefined);
  t.mock.timers.tick(1);
  const timeout = resumed.claim('reply')!;
  assert.equal(timeout.event.messageId, 'm3');
  assert.equal(timeout.attempts, 1);
  assert.equal(resumed.get('m2')?.pending, 1);
});

test('context backoff survives restart without exhausting processing attempts or restoring a stale claim', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const store = fixture(t);
  let db = store.db;
  db.ingest(event(1));
  db.ingest(event(2, tag));
  let job = db.claim('reply')!;
  for (const [i, wait] of [1000, 4000].entries()) {
    const stale = job;
    const edit = i + 3;
    db.observe(job, db.get('m1')!.event);
    db.ingest(event(edit, { kind: 'edit', messageId: 'm1', text: 'revision ' + edit }));
    db = store.open();
    t.mock.timers.tick(wait - 1);
    assert.equal(db.claim('reply'), undefined);
    t.mock.timers.tick(1);
    job = db.claim('reply')!;
    assert.equal(job.attempts, 1);
    assert.equal(job.generation, i + 1);
    db.finish(stale);
    assert.ok(!db.current(stale) && db.current(job));
    db.observe(stale, db.get('m1')!.event);
    db.ingest(event(edit + 10, { kind: 'edit', messageId: 'm1', timestamp: edit * 1000 + 1 }));
    assert.ok(db.current(job));
  }
  db.fail(job, 'temporary', true);
  assert.equal(db.claim(), undefined);
  t.mock.timers.tick(1000);
  assert.deepEqual(db.claim('reply'), { ...job, attempts: 2 });
});

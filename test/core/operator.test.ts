import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { runNext } from '../../src/core/worker.ts';
import { event, fixture, pdf, tag } from '../memory/fixtures.ts';
import { fakeGate, features } from './fixtures.ts';

const text = 'https://example.org/private';
const none = { eligible: 0, retried: 0 };

test('only failed jobs on active revisions are counted for retry, even after edits and deletes', (t) => {
  const { db, open } = fixture(t);
  for (let i = 1; i <= 3; i++) {
    db.ingest(event(i, { text, attachments: [pdf] }));
    db.fail(db.claim()!, 'failed attachment', false);
    db.fail(db.claim()!, 'failed link', false);
  }
  assert.deepEqual(db.retryFailed({ commit: false }), { eligible: 6, retried: 0 });
  db.ingest(event(4, { messageId: 'm1', kind: 'edit', attachments: [pdf] }));
  db.ingest(event(5, { messageId: 'm2', kind: 'delete' }));
  const current = db.claim()!;
  assert.deepEqual(db.jobs(), {
    counts: [
      { kind: 'attachment', status: 'failed', count: 1 },
      { kind: 'attachment', status: 'running', count: 1 },
      { kind: 'links', status: 'failed', count: 1 },
    ],
    retryable: 2,
  });
  assert.deepEqual(db.retryFailed({ commit: true }), { eligible: 2, retried: 2 });
  assert.ok(db.current(current));
  db.finish(current);
  const resumed = open();
  assert.equal(resumed.claim()?.event.messageId, 'm3');
  assert.equal(resumed.claim()?.event.messageId, 'm3');
  assert.equal(resumed.claim(), undefined);
});

test('retry respects current page, history, transcription and embedding settings and skips cancellations', (t) => {
  const { db, options, open } = fixture(t, { embeddings: true, fetchImportedLinks: true });
  db.ingest(event(1, { text, origin: 'history' }));
  db.ingest(event(2, { text, origin: 'import' }));
  db.ingest(event(3, { text, attachments: [{ ...pdf, kind: 'audio', mime: 'audio/ogg' }, pdf] }));
  for (let job; (job = db.claim());) db.fail(job, 'offline', false);
  db.ingest(event(4, { text })); // queued link and embedding will be cancelled on restart
  Object.assign(options, { pages: false, transcription: false, embeddings: false });
  const disabled = open();
  assert.equal(disabled.jobs().retryable, 1);
  assert.deepEqual(disabled.retryFailed({ commit: true }), { eligible: 1, retried: 1 });
  const file = disabled.claim()!;
  assert.deepEqual(file.attachment, pdf);
  disabled.finish(file);
  assert.equal(disabled.claim(), undefined);
  options.pages = true;
  options.fetchImportedLinks = false;
  const live = open();
  assert.deepEqual(live.retryFailed({ commit: true }), { eligible: 1, retried: 1 });
  const link = live.claim()!;
  assert.equal(link.url, text);
  assert.equal(link.event.origin, 'live');
  live.finish(link);
  assert.deepEqual(live.retryFailed({ commit: true }), none);
  Object.assign(options, { embeddings: true, transcription: true, fetchImportedLinks: true });
  const enabled = open();
  assert.equal(enabled.jobs().retryable, 6);
  assert.deepEqual(enabled.retryFailed({ commit: true }), { eligible: 6, retried: 6 });
  assert.deepEqual(
    enabled.jobs().counts.filter((row) => row.status === 'cancelled'),
    [
      { kind: 'embed', status: 'cancelled', count: 1 },
      { kind: 'links', status: 'cancelled', count: 1 },
    ],
  );
});

test('a fresh consolidation budget cannot revive a previous claim or a failed reply', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 100_000 });
  const { db } = fixture(t);
  for (let i = 1; i <= 20; i++) db.ingest(event(i, i === 1 ? tag : {}));
  db.fail(db.claim('reply')!, 'ambiguous submission', false);
  const first = db.claim()!;
  for (let i = 1; i <= 3; i++) {
    const job = i === 1 ? first : db.claim()!;
    db.observe(job, db.get('m2')!.event);
    db.ingest(event(20 + i, { messageId: 'm2', kind: 'edit' }));
    t.mock.timers.tick(5000);
  }
  assert.equal(db.claim(), undefined);
  assert.deepEqual(db.retryFailed({ commit: true }), { eligible: 1, retried: 1 });
  const retry = db.claim()!;
  assert.equal(retry.kind, 'consolidate');
  assert.equal(retry.attempts, 1);
  assert.equal(retry.generation, 0);
  db.finish(first);
  assert.ok(!db.current(first) && db.current(retry));
  db.observe(retry, db.get('m2')!.event);
  db.ingest(event(24, { messageId: 'm2', kind: 'edit' }));
  t.mock.timers.tick(1000);
  assert.equal(db.claim()?.generation, 1);
  assert.equal(db.claim(), undefined);
});

test('retrying a link leaves an exhausted embedding failed until explicitly retried', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 100_000 });
  const { db } = fixture(t, { embeddings: true });
  db.ingest(event(1, { text }));
  db.fail(db.claim()!, 'unavailable', false);
  for (let i = 1; i <= 3; i++) {
    const job = db.claim()!;
    assert.equal(job.attempts, i);
    db.fail(job, 'offline', true);
    t.mock.timers.tick(60_000);
  }
  db.retryFailed({ commit: true, kind: 'links' });
  const page = db.claim()!;
  db.enrich(page, 'Monday', 'page');
  db.finish(page);
  assert.equal(db.claim(), undefined);
  assert.deepEqual(db.retryFailed({ commit: true, kind: 'embed' }), { eligible: 1, retried: 1 });
  const embed = db.claim()!;
  assert.equal(embed.attempts, 1);
  db.fail(embed, 'offline', true);
  assert.equal(db.claim(), undefined);
  t.mock.timers.tick(15_000);
  assert.equal(db.claim()?.attempts, 2);
});

test('successful retries refresh a completed embedding and fence a late embedding result', async (t) => {
  const { db, open } = fixture(t, { embeddings: true });
  db.ingest(event(1, { text, attachments: [pdf] }));
  const oldFile = db.claim()!;
  db.fail(oldFile, 'offline', false);
  db.fail(db.claim()!, 'offline', false);
  const oldVector = db.claim()!;
  db.setEmbedding(oldVector, [1, 0]);
  db.finish(oldVector);
  db.retryFailed({ commit: true, kind: 'attachment' });
  const file = db.claim()!;
  db.enrich(oldFile, 'stale', 'pdf');
  assert.deepEqual(db.get('m1')?.derived, []);
  assert.equal(db.search('', [1, 0]).length, 1);
  db.enrich(file, 'Monday', 'pdf');
  db.finish(file);
  assert.deepEqual(db.search('', [1, 0]), []);
  const pending = db.claim()!;
  assert.equal(pending.kind, 'embed');
  db.retryFailed({ commit: true, kind: 'links' });
  const page = db.claim()!;
  db.enrich(page, 'Tuesday', 'page');
  assert.equal(db.claim(), undefined);
  db.finish(page);
  assert.equal(db.current(pending), false);
  const resumed = open();
  const inputs: string[] = [];
  const gate = fakeGate({
    embed: async (input) => {
      resumed.setEmbedding(pending, [1, 0]);
      resumed.finish(pending);
      inputs.push(input);
      return [0, 1];
    },
  });
  await runNext({
    memory: resumed,
    features: { ...features, embeddings: true },
    gate: () => gate,
    adapter: { media: async () => assert.fail(), reply: async () => assert.fail() },
  });
  assert.deepEqual(inputs, ['[link]\nMonday\nTuesday']);
  assert.equal(resumed.search('', [0, 1]).length, 1);
  assert.equal(resumed.search('', [1, 0]).length, 0);
  assert.equal(resumed.claim(), undefined);
});

test('preview is read-only and a failed retry transaction leaves the queue untouched', (t) => {
  const { db, options, close, open } = fixture(t);
  db.ingest(event(1, { text }));
  db.fail(db.claim()!, 'offline', false);
  close();
  const raw = new DatabaseSync(join(options.dataDir, 'memory.sqlite'));
  raw.exec(`CREATE TRIGGER reject BEFORE DELETE ON jobs BEGIN SELECT RAISE(ABORT,'reject'); END`);
  raw.close();
  const resumed = open();
  const before = resumed.jobs();
  assert.deepEqual(resumed.retryFailed({ commit: false }), { eligible: 1, retried: 0 });
  assert.throws(() => resumed.retryFailed({ commit: true }), /reject/);
  assert.deepEqual(resumed.jobs(), before);
  assert.equal(resumed.claim(), undefined);
});

test('failed jobs disclose only known codes and exclude unusable media from retries', (t) => {
  const { db } = fixture(t);
  const reasons = [
    'malformed',
    'too_large',
    'unsupported',
    'output_too_large',
    'rpc_410',
    'rpc_413',
    'rpc_503',
    'PRIVATE REASON',
  ];
  for (const [i, code] of reasons.entries()) {
    db.ingest(event(i + 1, { attachments: [pdf] }));
    db.fail(db.claim()!, code, false);
  }
  const jobs = db.jobs();
  assert.equal(jobs.retryable, 2);
  assert.equal(jobs.counts.length, reasons.length);
  assert.doesNotMatch(JSON.stringify(jobs), /PRIVATE/);
  assert(jobs.counts.some((row) => row.failure === 'rpc_410' && row.count === 1));
  assert.deepEqual(db.retryFailed({ commit: true }), { eligible: 2, retried: 2 });
  assert.equal(db.claim()?.event.messageId, 'm7');
  assert.equal(db.claim()?.event.messageId, 'm8');
  assert.equal(db.claim(), undefined);
});

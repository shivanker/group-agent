import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { coreServer } from '../../src/core/server.ts';
import { callLocal, listenLocal } from '../../src/shared/rpc.ts';
import { event, fixture, pdf, tag } from '../memory/fixtures.ts';

const operator = 'o'.repeat(32);
const events = 'e'.repeat(32);
const imports = 'i'.repeat(32);

async function setup(t: TestContext, operatorToken?: string) {
  const { db, options } = fixture(t);
  const server = coreServer(db, options.groupId, events, imports, 'm'.repeat(32), operatorToken);
  const socketPath = join(options.dataDir, 'core.sock');
  await listenLocal(server, socketPath);
  t.after(() => {
    server.close();
  });
  return {
    db,
    call: (path: string, body: unknown, token = operator) =>
      callLocal({ socketPath, token }, path, body),
  };
}

test('operator routes require a separate capability and strict request bodies', async (t) => {
  const disabled = await setup(t);
  const { call } = await setup(t, operator);
  for (const token of [events, imports])
    assert.throws(
      () => coreServer(disabled.db, 'group', events, imports, 'm'.repeat(32), token),
      /separate token/,
    );
  for (const [path, body] of [
    ['/v1/jobs', null],
    ['/v1/retry-failed', { commit: true }],
    ['/v1/build-memory', { commit: true }],
  ] as const) {
    await assert.rejects(disabled.call(path, body), { status: 403 });
    for (const token of [events, imports])
      await assert.rejects(call(path, body, token), { status: 403 });
  }
  for (const path of ['/v1/events', '/v1/import'])
    await assert.rejects(call(path, null), { status: 403 });
  await assert.rejects(call('/v1/jobs', {}), { status: 400 });
  for (const body of [
    null,
    {},
    { commit: 'false' },
    { commit: true, kind: 'reply' },
    { commit: true, kind: null },
    { commit: true, extra: 1 },
  ])
    await assert.rejects(call('/v1/retry-failed', body), { status: 400 });
  for (const body of [null, {}, { commit: 1 }, { commit: true, extra: 1 }])
    await assert.rejects(call('/v1/build-memory', body), { status: 400 });
  assert.deepEqual(await call('/v1/build-memory', { commit: true }), { notes: 0, queued: false });
  assert.deepEqual(await call('/v1/jobs', null), { counts: [], retryable: 0 });
});

test('operator sees only aggregates and can preview and commit a single kind once', async (t) => {
  const { db, call } = await setup(t, operator);
  db.ingest(event(1, { ...tag, attachments: [pdf], text: 'private https://example.org' }));
  for (let job; (job = db.claim());) db.fail(job, 'private failure', false);
  const before = {
    counts: [
      { kind: 'attachment', status: 'failed', count: 1 },
      { kind: 'links', status: 'failed', count: 1 },
      { kind: 'reply', status: 'failed', count: 1 },
    ],
    retryable: 2,
  };
  assert.deepEqual(await call('/v1/jobs', null), before);
  const retry = (commit: boolean) => call('/v1/retry-failed', { commit, kind: 'links' });
  assert.deepEqual(await retry(false), { eligible: 1, retried: 0 });
  assert.deepEqual(await call('/v1/jobs', null), before);
  assert.equal(db.claim(), undefined);
  assert.deepEqual(await retry(true), { eligible: 1, retried: 1 });
  assert.deepEqual(await retry(true), { eligible: 0, retried: 0 });
  assert.equal(db.claim()?.kind, 'links');
  assert.equal(db.claim(), undefined);
  assert.deepEqual(await call('/v1/retry-failed', { commit: true }), { eligible: 1, retried: 1 });
  assert.deepEqual(db.claim()?.attachment, pdf);
  assert.equal(db.claim(), undefined);
});

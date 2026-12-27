import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseCommand } from '../../scripts/ops/args.ts';
import { queue } from '../../scripts/ops/work.ts';
import { coreServer } from '../../src/core/server.ts';
import { operatorToken } from '../../src/shared/operator.ts';
import { listenLocal } from '../../src/shared/rpc.ts';
import { event, fixture, pdf, tag } from '../memory/fixtures.ts';

test('operator commands speak to the current core without disclosing or requeuing replies', async (t) => {
  const { db, options } = fixture(t);
  const cwd = process.cwd();
  process.chdir(options.dataDir);
  const token = '1'.repeat(64);
  mkdirSync('secrets/live', { recursive: true });
  mkdirSync('data/live/ipc/core', { recursive: true });
  writeFileSync('secrets/live/operator', token);
  const server = coreServer(
    db,
    options.groupId,
    'e'.repeat(32),
    'i'.repeat(32),
    'm'.repeat(32),
    operatorToken(token, options.groupId),
  );
  t.after(() => {
    server.close();
    process.chdir(cwd);
  });
  await listenLocal(server, 'data/live/ipc/core/api.sock');
  db.ingest(event(1, { ...tag, text: 'PRIVATE CONTENT', attachments: [pdf] }));
  for (let job; (job = db.claim());) db.fail(job, 'PRIVATE FAILURE', false);

  let printed = '';
  t.mock.method(console, 'info', (...args: unknown[]) => {
    printed += args.join(' ') + '\n';
  });
  t.mock.method(console, 'error', (...args: unknown[]) => {
    printed += args.join(' ') + '\n';
  });
  const run = (args: string, group = options.groupId) =>
    queue(parseCommand(args.split(' '))!, { GROUP_ID: group });
  await run('jobs');
  assert.match(printed, /reply +failed +1/);
  assert.match(printed, /Eligible for retry 1/);
  await run('retry-failed --kind attachment');
  assert.equal(db.claim(), undefined);
  await assert.rejects(run('retry-failed --commit', 'different'), /access denied/);
  assert.equal(db.claim(), undefined);
  await run('retry-failed --kind attachment --commit');
  assert.equal(db.claim()?.kind, 'attachment');
  assert.equal(db.claim(), undefined);
  assert.match(printed, /Requeued 1 attachment/);

  db.putNote({
    category: 'people',
    title: 'PRIVATE',
    text: 'PRIVATE',
    status: 'confirmed',
    sourceIds: ['m1'],
  });
  await run('build-memory');
  assert.match(printed, /1 notes are not on a memory page \(live\)\.\nNo changes made/);
  assert.equal(db.claim(), undefined);
  await run('build-memory --commit');
  assert.match(printed, /Filing them in the background/);
  assert.equal(db.claim()?.kind, 'memory');
  await run('build-memory --commit');
  assert.match(printed, /Nothing queued/);
  assert.doesNotMatch(printed, new RegExp('PRIVATE|' + token));
});

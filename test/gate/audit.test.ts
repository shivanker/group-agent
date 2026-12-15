import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Audit, Denied, newTrace } from '../../src/gate/audit.ts';

test('the audit precedes I/O, keeps metadata only and recovers interrupted rows', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-'));
  const file = join(dir, 'audit.sqlite');
  const audit = new Audit(file, 7);
  const reader = new DatabaseSync(file, { readOnly: true });
  t.after(() => {
    reader.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const rows = () => reader.prepare('SELECT * FROM audit ORDER BY id').all();
  const job = {
    operation: 'page',
    trace: newTrace(),
    method: 'GET',
    url: new URL('https://name:private@example.org/secret?token=signature'),
  } as const;
  await audit.track(job, async (stats) => {
    assert.equal(rows()[0]?.reason, 'connecting');
    stats.bytesIn = 91;
    stats.status = 200;
  });
  await assert.rejects(
    audit.track(job, async () => {
      throw new Denied('unapproved URL');
    }),
  );
  await assert.rejects(
    audit.track(job, async () => {
      throw new Error('super-private');
    }),
  );
  audit.begin(job);
  assert.deepEqual(
    rows().map((r) => r.decision),
    ['allowed', 'blocked', 'failed', 'allowed'],
  );
  assert.equal(rows()[0]?.bytesIn, 91);
  assert.doesNotMatch(JSON.stringify(rows()), /name:|private|secret|signature|token/);
  audit.close();
  const next = new Audit(file, 7);
  assert.equal(rows()[3]?.reason, 'interrupted');
  next.prune(Date.now() + 8 * 86_400_000);
  assert.equal(rows().length, 0);
  next.close();
  let connected = false;
  await assert.rejects(
    next.track(job, async () => {
      connected = true;
    }),
  );
  assert.equal(connected, false);
});

test('an active tunnel survives pruning even when open longer than retention', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ongoing-'));
  const file = join(dir, 'log.sqlite');
  const audit = new Audit(file, 1);
  const reader = new DatabaseSync(file, { readOnly: true });
  t.after(() => {
    reader.close();
    audit.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const tunnel = audit.begin({ trace: newTrace(), operation: 'tunnel', method: 'CONNECT' });
  tunnel.connected();
  audit.prune(Date.now() + 2 * 86400000);
  tunnel.progress.bytesIn = 1234;
  tunnel.done();
  const closed = reader.prepare('SELECT * FROM audit').get();
  assert.equal(closed?.reason, 'connection closed');
  assert.equal(closed?.bytesIn, 1234);
  audit.prune(Date.now() + 3 * 86400000);
  assert.equal(reader.prepare('SELECT * FROM audit').get(), undefined);
});

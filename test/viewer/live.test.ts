import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AddressInfo } from 'node:net';
import type { AuditRecord } from '../../src/shared/audit.ts';
import { Audit, Denied } from '../../src/gate/audit.ts';
import { createViewer } from '../../src/viewer/index.ts';
import { MAX_WATCH, UNFINISHED_REASONS } from '../../src/viewer/query.ts';
import {
  PENDING_LIMIT,
  Pending,
  UNFINISHED_REASONS as CLIENT_UNFINISHED,
  WATCH_LIMIT,
  reconcile,
  type Reply,
} from '../../src/viewer/static/live.js';

const T0 = Date.UTC(2026, 0, 1, 12);

function rec(id: number, overrides: Partial<AuditRecord> = {}): AuditRecord {
  return {
    id,
    time: T0 + id,
    trace: `trace-${id}`,
    component: 'gate',
    operation: 'tunnel',
    provider: null,
    model: null,
    destination: 'chat.example:443',
    method: 'CONNECT',
    decision: 'allowed',
    reason: 'connection closed',
    status: null,
    durationMs: 10,
    bytesIn: 1,
    bytesOut: 1,
    source: null,
    ...overrides,
  };
}

const open = (id: number, overrides: Partial<AuditRecord> = {}) =>
  rec(id, { reason: 'connected', durationMs: 0, bytesIn: 0, bytesOut: 0, ...overrides });

const reply = (r: Partial<Reply>): Reply => ({ records: [], current: [], gone: [], ...r });
const ids = (list: { id: number }[]) => list.map((r) => r.id);

test('client and server agree on which reasons mean unfinished', () => {
  assert.deepEqual([...CLIENT_UNFINISHED], [...UNFINISHED_REASONS]);
  assert.equal(WATCH_LIMIT, MAX_WATCH);
});

test('reconcile updates finished rows in place and keeps order and paging', () => {
  const pending = new Pending();
  const records = [open(5), rec(3), open(2)];
  pending.note(records);
  assert.equal(pending.size, 2);

  const done = rec(5, { status: 200, durationMs: 950, bytesIn: 4096, bytesOut: 300 });
  const result = reconcile(
    records,
    true,
    reply({
      current: [
        { record: done, matches: true },
        { record: open(2), matches: true },
      ],
    }),
    pending,
  );
  assert.deepEqual(ids(result.records), [5, 3, 2]);
  assert.deepEqual(result.changed, [done]);
  assert.deepEqual(result.added, []);
  assert.deepEqual(result.removed, []);
  // The unchanged open row is not an event; the finished one is, and is no longer pending.
  assert.deepEqual(result.events, [done]);
  assert.equal(pending.get(5), undefined);
  assert.ok(pending.get(2));
  // The caller's array is left alone, so a stale render cannot be mutated underneath it.
  assert.equal(records[0]!.reason, 'connected');
});

test('reconcile removes rows that stop matching and adds rows that start to', () => {
  const pending = new Pending();
  const records = [rec(9), open(7), rec(4)];
  pending.note([...records, open(6), open(2)]);

  const result = reconcile(
    records,
    true,
    reply({
      records: [rec(10)],
      current: [
        { record: rec(7, { decision: 'failed', reason: 'operation failed' }), matches: false },
        { record: rec(6, { decision: 'failed', reason: 'operation failed' }), matches: true },
        // Older than the loaded window while more pages exist: left for "Load older".
        { record: rec(2, { decision: 'failed', reason: 'operation failed' }), matches: true },
      ],
    }),
    pending,
  );
  assert.deepEqual(ids(result.records), [10, 9, 6, 4]);
  assert.deepEqual(ids(result.added), [10, 6]);
  assert.deepEqual(result.removed, [7]);
  assert.deepEqual(ids(result.events), [10, 7, 6, 2]);
  assert.equal(pending.size, 0);

  // With every matching row loaded, an older row that starts to match joins at its place.
  const all = reconcile(
    [rec(9), rec(4)],
    false,
    reply({ current: [{ record: rec(2), matches: true }] }),
    new Pending(),
  );
  assert.deepEqual(ids(all.records), [9, 4, 2]);
});

test('reconcile drops rows that left the table and remembers new unfinished ones', () => {
  const pending = new Pending();
  pending.note([open(3), open(8)]);
  const result = reconcile(
    [rec(4), open(3)],
    false,
    reply({ current: [{ record: open(11), matches: false }], gone: [3, 8] }),
    pending,
  );
  assert.deepEqual(ids(result.records), [4]);
  assert.deepEqual(result.removed, [3]);
  assert.deepEqual(ids(result.events), [11]);
  assert.deepEqual(pending.take(), [11]);
});

test('pending IDs rotate so every one is re-read within a few polls', () => {
  const pending = new Pending();
  pending.note(Array.from({ length: 120 }, (_, i) => open(i + 1)));
  const seen = new Set<number>();
  for (let poll = 0; poll < 3; poll += 1) {
    const batch = pending.take();
    assert.ok(batch.length <= WATCH_LIMIT);
    for (const id of batch) seen.add(id);
  }
  assert.equal(seen.size, 120);

  const many = new Pending();
  many.note(Array.from({ length: PENDING_LIMIT + 10 }, (_, i) => open(i + 1)));
  assert.equal(many.size, PENDING_LIMIT);
  assert.equal(many.get(1), undefined);
});

// The rest drives real rows through the gate's own audit writer and follows them as the browser
// does: load a page, then poll /api/updates and merge each reply with `reconcile`.

async function startViewer(t: import('node:test').TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'viewer-live-'));
  const path = join(dir, 'audit.sqlite');
  const audit = new Audit(path, 30);
  const viewer = createViewer(path);
  await new Promise<void>((resolve) => viewer.listen(0, '127.0.0.1', resolve));
  const port = (viewer.address() as AddressInfo).port;
  t.after(async () => {
    await new Promise((resolve) => viewer.close(resolve));
    audit.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const get = async <T>(query: string): Promise<{ status: number; body: T }> => {
    const response = await fetch(`http://127.0.0.1:${port}${query}`);
    return { status: response.status, body: (await response.json()) as T };
  };
  return { audit, get, path };
}

type List = { records: AuditRecord[]; hasMore: boolean };
type Updates = Reply & { hasMore: boolean };

test('live polls follow rows the gate rewrites, in and out of the filters', async (t) => {
  const { audit, get } = await startViewer(t);
  const tunnel = audit.begin({ trace: 'tunnel', operation: 'tunnel', method: 'CONNECT' });
  const call = audit.begin({ trace: 'reply', operation: 'complete', method: 'POST' });
  audit.blocked('core');

  // The client shows failed requests only, so neither open row is loaded yet.
  const filter = 'decision=failed';
  const first = await get<List>(`/api/records?${filter}`);
  assert.deepEqual(first.body.records, []);
  let records: AuditRecord[] = first.body.records;
  const pending = new Pending();
  pending.note(records);

  const poll = async () => {
    const watch = pending.take();
    const after = records[0]?.id ?? 0;
    const query = `/api/updates?${filter}&after=${after}${watch.length ? `&watch=${watch}` : ''}`;
    const { status, body } = await get<Updates>(query);
    assert.equal(status, 200);
    const result = reconcile(records, false, body, pending);
    records = result.records;
    return result;
  };

  const opening = await poll();
  assert.deepEqual(opening.records, []);
  // Both open rows are reported as not matching, and the client keeps watching them.
  assert.deepEqual(
    opening.events.map((r) => [r.id, r.reason]),
    [
      [2, 'connecting'],
      [1, 'connecting'],
    ],
  );
  assert.equal(pending.size, 2);

  tunnel.progress.bytesIn = 512;
  tunnel.connected();
  const connected = await poll();
  assert.deepEqual(
    connected.events.map((r) => [r.id, r.reason, r.bytesIn]),
    [[1, 'connected', 512]],
  );

  // A failure moves the call into the filtered view without a reload.
  call.failed(new Error('synthetic'));
  const failed = await poll();
  assert.deepEqual(ids(failed.added), [2]);
  assert.equal(records[0]!.reason, 'operation failed');
  assert.equal(pending.get(2), undefined);

  // The tunnel closes normally; it never matched, so the view stays as it is.
  tunnel.progress.status = 200;
  tunnel.done();
  const closed = await poll();
  assert.deepEqual(ids(records), [2]);
  assert.deepEqual(
    closed.events.map((r) => [r.id, r.reason, r.status]),
    [[1, 'connection closed', 200]],
  );
  assert.equal(pending.size, 0);
  const quiet = await poll();
  assert.deepEqual(quiet.events, []);

  // An unfiltered view updates the same rows in place instead.
  const row = audit.begin({ trace: 'page', operation: 'page', method: 'GET' });
  const everything = await get<List>('/api/records');
  const shown = new Pending();
  shown.note(everything.body.records);
  row.failed(new Denied('unapproved URL'));
  const after = everything.body.records[0]!.id;
  const { body } = await get<Updates>(`/api/updates?after=${after}&watch=${shown.take()}`);
  const merged = reconcile(everything.body.records, false, body, shown);
  assert.deepEqual(
    merged.changed.map((r) => [r.id, r.decision, r.reason]),
    [[after, 'blocked', 'unapproved URL']],
  );
  assert.deepEqual(ids(merged.records), ids(everything.body.records));
});

test('updates report rows that left the table and refuse bad watch lists', async (t) => {
  const { audit, get, path } = await startViewer(t);
  audit.begin({ trace: 'x', operation: 'tunnel', method: 'CONNECT' });
  const before = await get<Updates>('/api/updates?watch=1,99');
  assert.deepEqual(before.body.gone, [99]);
  assert.deepEqual(
    before.body.current.map((c) => [c.record.id, c.matches]),
    [[1, true]],
  );

  const writer = new DatabaseSync(path);
  writer.exec('DELETE FROM audit');
  writer.close();
  const after = await get<Updates>('/api/updates?after=5&watch=1');
  assert.deepEqual(after.body, { records: [], hasMore: false, current: [], gone: [1] });

  const tooMany = Array.from({ length: MAX_WATCH + 1 }, (_, i) => i + 1).join(',');
  for (const bad of ['watch=x', 'watch=1,,2', `watch=${tooMany}`, 'watch=1&watch=2', 'before=3']) {
    const reply = await get<{ error: string }>(`/api/updates?${bad}`);
    assert.equal(reply.status, 400, bad);
    assert.equal(reply.body.error, 'bad_request');
  }
});

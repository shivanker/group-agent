import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { Post } from '../../src/shared/provenance.ts';
import { Audit, newTrace } from '../../src/gate/audit.ts';
import { Sources } from '../../src/gate/sources.ts';
import { checkReply, readPage } from '../../src/gate/pages.ts';
import type { Transport } from '../../src/gate/network.ts';
import { join } from 'node:path';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

const url = 'https://example.org/a?signature=secret';
const other = 'https://example.org/b';
const post: Post = {
  groupId: 'group',
  messageId: 'one',
  eventId: 'a',
  origin: 'live',
  kind: 'message',
  timestamp: 1,
  urls: [url],
};
test('edited grants are durable, scoped and revoked without storing signed URLs', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'grants-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'sources.sqlite');
  const sources = new Sources(filename, post.groupId);
  assert.throws(() => new Sources(filename, post.groupId), /locked/);
  assert.throws(() => sources.post({ ...post, groupId: 'other' }), /not authorized/);
  sources.post(post);
  assert.ok(sources.find(url));
  assert.equal(sources.find(url + '2'), undefined);
  sources.post({ ...post, kind: 'edit', timestamp: 2, urls: [other] });
  sources.post(post);
  assert.equal(sources.find(url), undefined);
  assert.ok(sources.find(other));
  sources.close();
  assert.throws(() => new Sources(filename, 'other'), /another group/);
  const reopened = new Sources(filename, post.groupId);
  reopened.post({ ...post, kind: 'delete' });
  reopened.post({ ...post, kind: 'edit', timestamp: 3, urls: [other] });
  assert.equal(reopened.find(other), undefined);
  reopened.close();
  assert.equal(readFileSync(filename).includes('signature'), false);
});

test('only a matching revision can downgrade an existing grant and the restriction survives restart', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'retry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'sources.sqlite');
  const first = new Sources(file, post.groupId);
  const edit: Post = { ...post, kind: 'edit', eventId: 'c', timestamp: 2, urls: [other] };
  first.post(post);
  first.post({ ...post, origin: 'history', eventId: 'b' });
  assert.ok(first.find(url));
  first.post(edit);
  first.post({ ...post, origin: 'history' });
  first.post({ ...edit, eventId: 'b', origin: 'history' });
  assert.ok(first.find(other));
  first.post({ ...edit, origin: 'history' });
  first.close();
  const sources = new Sources(file, post.groupId);
  t.after(() => sources.close());
  sources.post(edit);
  assert.equal(sources.find(other), undefined);
  assert.ok(sources.find(other, true));
  assert.equal(sources.find(url, true), undefined);
  sources.post({ ...post, kind: 'delete', eventId: 'd' });
  sources.post({ ...edit, origin: 'history' });
  assert.equal(sources.find(other, true), undefined);
});

test('a grant for a hostname never approves a longer token in the final reply', async (t) => {
  const sources = new Sources(':memory:', post.groupId);
  const audit = new Audit(':memory:', 2);
  t.after(() => {
    sources.close();
    audit.close();
  });
  const policy = { audit, sources, search: false, pages: true };
  const origin = 'https://example.org';
  sources.post({ ...post, urls: [origin] });
  const checked: string[] = [];
  const resolve = async (url: URL) => {
    checked.push(url.hostname);
    return '93.184.216.34';
  };
  await assert.rejects(
    checkReply(policy, newTrace(), origin + '%2Eexample%2Eorg', resolve),
    /disallowed reply URL/,
  );
  assert.deepEqual(checked, []);
  await checkReply(policy, newTrace(), `See (${origin}).`, resolve);
  assert.deepEqual(checked, ['example.org']);
});

test('redirects require their own exact source, even when the first URL is trusted', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'redirects-'));
  const file = join(dir, 'audit.sqlite');
  const sources = new Sources(':memory:', post.groupId);
  const audit = new Audit(file, 2);
  const reader = new DatabaseSync(file, { readOnly: true });
  t.after(() => {
    reader.close();
    audit.close();
    sources.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const sent: string[] = [];
  let destination = other;
  const transport: Transport = async (req, progress) => {
    sent.push(req.url.href);
    assert.equal(req.headers?.cookie, undefined);
    if (req.url.href === url) {
      progress.status = 302;
      return { status: 302, headers: { location: destination }, body: Buffer.alloc(0) };
    }
    return {
      status: 200,
      headers: { 'content-type': 'text/html' },
      body: Buffer.from('<p>Monday</p><script>secret</script>'),
    };
  };
  const policy = { audit, sources, transport, search: false, pages: true };
  sources.post(post);
  const trace = newTrace();
  await assert.rejects(readPage(policy, trace, url), /unapproved URL/);
  assert.deepEqual(sent, [url]);
  sources.searched(trace, other);
  assert.equal(await readPage(policy, trace, url), 'Monday');
  assert.deepEqual(sent, [url, url, other]);
  destination = 'http://127.0.0.1/';
  sources.post({ ...post, messageId: 'two', urls: [destination] });
  await assert.rejects(readPage(policy, trace, url), /public address/);
  assert.equal(sent.length, 4);
  await assert.rejects(readPage({ ...policy, pages: false }, trace, url), /disabled/);
  const resolve = async () => '93.184.216.34';
  await checkReply(policy, trace, 'See ' + url, resolve);
  await assert.rejects(checkReply(policy, trace, 'See ' + url + '2', resolve), /unapproved URL/);
  await assert.rejects(checkReply(policy, trace, 'fake.com', resolve), /disallowed reply URL/);
  const rows = reader.prepare('SELECT * FROM audit ORDER BY id').all();
  assert.equal(rows.length, 10);
  assert.ok(rows.every((row) => row.trace === trace));
  assert.equal(rows[0]?.status, 302);
  assert.equal(rows[1]?.decision, 'blocked');
  assert.equal(rows[3]?.source, 'search ' + trace);
  assert.doesNotMatch(JSON.stringify(rows), /secret|signature/);
});

test('historical reads obey the current policy across restarts without losing citation or live grants', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'history-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'grants.sqlite');
  const first = new Sources(file, post.groupId);
  first.post({ ...post, origin: 'import' });
  first.close();
  const sources = new Sources(file, post.groupId);
  const audit = new Audit(':memory:', 3);
  t.after(() => {
    sources.close();
    audit.close();
  });
  let reads = 0;
  const transport: Transport = async () => {
    reads++;
    return { body: Buffer.from('Monday'), status: 200, headers: { 'content-type': 'text/plain' } };
  };
  const policy = {
    sources,
    audit,
    transport,
    pages: true,
    search: false,
    fetchImportedLinks: false,
  };
  const trace = newTrace();
  await assert.rejects(readPage(policy, trace, url), /unapproved URL/);
  await checkReply(policy, trace, 'See ' + url, async () => '93.184.216.34');
  assert.equal(reads, 0);
  assert.equal(await readPage({ ...policy, fetchImportedLinks: true }, trace, url), 'Monday');
  await assert.rejects(readPage(policy, trace, url), /unapproved URL/);
  sources.post({ ...post, messageId: 'new-live' });
  assert.equal(await readPage(policy, trace, url), 'Monday');
  sources.post({ ...post, messageId: 'new-live', kind: 'delete' });
  await assert.rejects(readPage(policy, trace, url), /unapproved URL/);
  sources.searched(trace, url);
  assert.equal(await readPage(policy, trace, url), 'Monday');
  assert.equal(reads, 3);
});

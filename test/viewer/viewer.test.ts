import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AddressInfo } from 'node:net';
import type { AuditEntry, AuditRecord } from '../../src/shared/audit.ts';
import { createViewer, isLoopbackAddress, isLoopbackHost } from '../../src/viewer/index.ts';

const T0 = Date.UTC(2026, 0, 1, 12);

function createDb(path: string, entries: AuditEntry[]) {
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE audit (
    id INTEGER PRIMARY KEY, time INTEGER NOT NULL, trace TEXT NOT NULL, component TEXT NOT NULL,
    operation TEXT NOT NULL, provider TEXT, model TEXT, destination TEXT NOT NULL,
    method TEXT NOT NULL, decision TEXT NOT NULL, reason TEXT NOT NULL, status INTEGER,
    durationMs INTEGER NOT NULL, bytesIn INTEGER NOT NULL, bytesOut INTEGER NOT NULL, source TEXT
  )`);
  const insert = db.prepare(`INSERT INTO audit (time, trace, component, operation, provider, model,
    destination, method, decision, reason, status, durationMs, bytesIn, bytesOut, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const e of entries) {
    insert.run(
      e.time,
      e.trace,
      e.component,
      e.operation,
      e.provider,
      e.model,
      e.destination,
      e.method,
      e.decision,
      e.reason,
      e.status,
      e.durationMs,
      e.bytesIn,
      e.bytesOut,
      e.source,
    );
  }
  db.close();
}

function entry(overrides: Partial<AuditEntry>): AuditEntry {
  return {
    time: T0,
    trace: 'trace-a',
    component: 'core',
    operation: 'model.complete',
    provider: 'anthropic',
    model: 'synthetic-smart',
    destination: 'api.provider.example/v1/messages',
    method: 'POST',
    decision: 'allowed',
    reason: 'configured provider operation',
    status: 200,
    durationMs: 800,
    bytesIn: 2048,
    bytesOut: 512,
    source: null,
    ...overrides,
  };
}

const ENTRIES: AuditEntry[] = [
  entry({ time: T0 }),
  entry({
    time: T0 + 1000,
    operation: 'search.query',
    provider: 'parallel',
    model: null,
    destination: 'search.example/mcp',
  }),
  entry({
    time: T0 + 2000,
    component: 'gate',
    operation: 'page.fetch',
    provider: null,
    model: null,
    destination: 'news.example/article?token=[redacted]',
    method: 'GET',
    source: 'message:synthetic-1',
  }),
  entry({
    time: T0 + 3000,
    trace: 'trace-b',
    component: 'gate',
    operation: 'page.fetch',
    provider: null,
    model: null,
    destination: '10.0.0.1/admin',
    method: 'GET',
    decision: 'blocked',
    reason: 'private destination',
    status: null,
    durationMs: 1,
    bytesIn: 0,
    bytesOut: 0,
    source: 'search:synthetic',
  }),
  entry({
    time: T0 + 4000,
    trace: 'trace-c',
    component: 'adapter',
    operation: 'transport.connect',
    provider: null,
    model: null,
    destination: 'chat.example:443',
    method: 'CONNECT',
    decision: 'failed',
    reason: 'connection reset; 100% literal_match',
    status: 502,
    durationMs: 30000,
  }),
  ...Array.from({ length: 250 }, (_, i) =>
    entry({
      time: T0 + 10_000 + i,
      trace: `bulk-${i}`,
      operation: 'embed',
      provider: 'openai',
      model: 'synthetic-embed',
      destination: 'api.embed.example/v1/embeddings',
    }),
  ),
];

let dir: string;
let dbPath: string;
let server: http.Server;
let port: number;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'viewer-'));
  dbPath = join(dir, 'audit.sqlite');
  createDb(dbPath, ENTRIES);
  server = createViewer(dbPath);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

type Reply = { status: number; headers: http.IncomingHttpHeaders; body: string };

function request(
  path: string,
  {
    method = 'GET',
    headers = {},
    target = server,
  }: {
    method?: string;
    headers?: Record<string, string>;
    target?: http.Server;
  } = {},
): Promise<Reply> {
  const targetPort = (target.address() as AddressInfo).port;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: targetPort,
        path,
        method,
        headers: { host: `127.0.0.1:${targetPort}`, ...headers },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function getJson<T>(path: string): Promise<T> {
  const reply = await request(path);
  assert.equal(reply.status, 200, reply.body);
  assert.match(String(reply.headers['content-type']), /^application\/json/);
  return JSON.parse(reply.body) as T;
}

type List = { records: AuditRecord[]; hasMore: boolean };

test('serves the page and assets with a strict, self-only policy', async () => {
  const page = await request('/');
  assert.equal(page.status, 200);
  assert.match(String(page.headers['content-type']), /^text\/html/);
  const csp = String(page.headers['content-security-policy']);
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /script-src 'self'(;|$)/);
  assert.match(csp, /connect-src 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /require-trusted-types-for 'script'/);
  assert.doesNotMatch(csp, /unsafe/);
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  assert.equal(page.headers['x-frame-options'], 'DENY');
  assert.equal(page.headers['cross-origin-resource-policy'], 'same-origin');
  assert.equal(page.headers['referrer-policy'], 'no-referrer');
  assert.equal(page.headers['access-control-allow-origin'], undefined);

  for (const path of ['/app.js', '/live.js', '/app.css', '/favicon.svg']) {
    const reply = await request(path);
    assert.equal(reply.status, 200, path);
    // No remote assets, inline handlers or HTML-string sinks.
    assert.doesNotMatch(reply.body, /https?:\/\/(?!www\.w3\.org\/2000\/svg)/, path);
  }
  assert.doesNotMatch(page.body, /https?:\/\/(?!www\.w3\.org)/);
  assert.doesNotMatch(page.body, /\son[a-z]+=|<script(?![^>]*\ssrc=)|\sstyle=/i);
  const live = await request('/live.js');
  assert.match(String(live.headers['content-type']), /^text\/javascript/);
  const js = (await request('/app.js')).body + live.body;
  assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/);

  const head = await request('/', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.body, '');
});

test('refuses hosts other than loopback, foreign origins and writes', async () => {
  for (const host of [
    'evil.example',
    'localhost.evil.example',
    `evil.example:${port}`,
    '0.0.0.0',
  ]) {
    const reply = await request('/api/records', { headers: { host } });
    assert.ok([400, 421].includes(reply.status), `${host} -> ${reply.status}`);
    assert.doesNotMatch(reply.body, /trace-a/);
  }
  assert.equal((await request('/', { headers: { host: 'localhost:1' } })).status, 421);
  assert.equal((await request('/', { headers: { host: `localhost:${port}` } })).status, 200);
  assert.equal((await request('/', { headers: { host: `[::1]:${port}` } })).status, 200);

  const crossSite = await request('/api/records', { headers: { 'sec-fetch-site': 'cross-site' } });
  assert.equal(crossSite.status, 403);
  const sameSite = await request('/api/meta', { headers: { 'sec-fetch-site': 'same-site' } });
  assert.equal(sameSite.status, 403);
  const foreign = await request('/api/records', {
    headers: { origin: 'http://localhost:9999' },
  });
  assert.equal(foreign.status, 403);
  const own = await request('/api/records', {
    headers: { origin: `http://127.0.0.1:${port}`, 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(own.status, 200);
  // A link from elsewhere may open the page, which holds no data itself.
  const navigate = await request('/', {
    headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' },
  });
  assert.equal(navigate.status, 200);
  const script = await request('/app.js', {
    headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' },
  });
  assert.equal(script.status, 403);

  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
    const reply = await request('/api/records', { method });
    assert.equal(reply.status, 405, method);
    assert.equal(reply.headers.allow, 'GET, HEAD');
  }
});

test('checks hosts and client addresses as loopback', () => {
  assert.equal(isLoopbackAddress('127.0.0.1'), true);
  assert.equal(isLoopbackAddress('127.8.9.10'), true);
  assert.equal(isLoopbackAddress('::1'), true);
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackAddress('192.168.1.5'), false);
  assert.equal(isLoopbackAddress('::ffff:10.0.0.1'), false);
  assert.equal(isLoopbackAddress(undefined), false);
  assert.equal(isLoopbackHost('localhost:8080', 8080), true);
  assert.equal(isLoopbackHost('LOCALHOST:8080', 8080), true);
  assert.equal(isLoopbackHost('localhost', 80), true);
  assert.equal(isLoopbackHost('localhost', 8080), false);
  assert.equal(isLoopbackHost('127.0.0.1.nip.io:8080', 8080), false);
  assert.equal(isLoopbackHost('localhost.:8080', 8080), false);
  assert.equal(isLoopbackHost('user@localhost:8080', 8080), false);
  assert.equal(isLoopbackHost('[::1]:8080', 8080), true);
  assert.equal(isLoopbackHost('[::2]:8080', 8080), false);
});

test('lists newest first with bounded pages and keyset paging', async () => {
  const first = await getJson<List>('/api/records');
  assert.equal(first.records.length, 100);
  assert.equal(first.hasMore, true);
  assert.equal(first.records[0]!.id, ENTRIES.length);
  const ids = first.records.map((r) => r.id);
  assert.deepEqual(
    ids,
    [...ids].sort((a, b) => b - a),
  );
  const keys = Object.keys(first.records[0]!).sort();
  assert.deepEqual(keys, Object.keys(entry({})).concat('id').sort());

  const older = await getJson<List>(`/api/records?before=${ids.at(-1)}&limit=200`);
  assert.equal(older.records[0]!.id, ids.at(-1)! - 1);
  const newer = await getJson<List>(`/api/records?after=${ENTRIES.length - 2}`);
  assert.deepEqual(
    newer.records.map((r) => r.id),
    [ENTRIES.length, ENTRIES.length - 1],
  );
  assert.equal(newer.hasMore, false);

  for (const bad of [
    'limit=201',
    'limit=0',
    'limit=-1',
    'before=x',
    'before=1&after=2',
    'from=5&to=1',
  ]) {
    const reply = await request(`/api/records?${bad}`);
    assert.equal(reply.status, 400, bad);
    assert.equal(JSON.parse(reply.body).error, 'bad_request');
  }
  assert.equal((await request(`/api/records?q=${'x'.repeat(201)}`)).status, 400);
  assert.equal((await request(`/api/records?q=${Array(9).fill('a').join('+')}`)).status, 400);
  assert.equal((await request('/api/records?component=shell')).status, 400);
  assert.equal((await request('/api/records?decision=maybe')).status, 400);
});

test('filters by component, provider, destination, outcome, time and search', async () => {
  const ops = async (query: string) =>
    (await getJson<List>(`/api/records?${query}`)).records.map((r) => r.operation).reverse();

  assert.deepEqual(await ops('component=gate'), ['page.fetch', 'page.fetch']);
  assert.deepEqual(await ops('component=adapter&component=gate'), [
    'page.fetch',
    'page.fetch',
    'transport.connect',
  ]);
  assert.deepEqual(await ops('provider=parallel'), ['search.query']);
  assert.deepEqual(await ops('provider=&decision=allowed'), ['page.fetch']);
  assert.deepEqual(await ops('provider=parallel&provider=&component=gate'), [
    'page.fetch',
    'page.fetch',
  ]);
  assert.deepEqual(await ops('decision=blocked'), ['page.fetch']);
  assert.deepEqual(await ops('decision=failed&decision=blocked'), [
    'page.fetch',
    'transport.connect',
  ]);
  assert.deepEqual(await ops('destination=NEWS.example'), ['page.fetch']);
  assert.deepEqual(await ops(`from=${T0 + 1000}&to=${T0 + 3000}`), [
    'search.query',
    'page.fetch',
    'page.fetch',
  ]);
  assert.deepEqual(await ops('q=private'), ['page.fetch']);
  assert.deepEqual(await ops('q=reset+chat.example'), ['transport.connect']);
  assert.deepEqual(await ops('q=502'), ['transport.connect']);
  assert.deepEqual(await ops('q=synthetic-1'), ['page.fetch']);
  // Wildcards in user text only match literally.
  assert.deepEqual(await ops('q=100%25'), ['transport.connect']);
  assert.deepEqual(await ops('q=literal_match'), ['transport.connect']);
  assert.deepEqual(await ops('q=%25%25%25'), []);
  assert.deepEqual(await ops('q=l_teral'), []);
  assert.deepEqual(await ops('trace=trace-a'), ['model.complete', 'search.query', 'page.fetch']);
  assert.deepEqual(await ops('trace=missing'), []);
});

test('returns a record with its trace, a trace on its own and a bounded summary', async () => {
  const detail = await getJson<{
    record: AuditRecord;
    related: { records: AuditRecord[]; truncated: boolean };
  }>('/api/records/2');
  assert.equal(detail.record.operation, 'search.query');
  assert.equal(detail.record.provider, 'parallel');
  assert.equal(detail.record.model, null);
  assert.deepEqual(
    detail.related.records.map((r) => r.id),
    [1, 2, 3],
  );
  assert.equal(detail.related.truncated, false);

  const blocked = await getJson<{ record: AuditRecord }>('/api/records/4');
  assert.equal(blocked.record.status, null);
  assert.equal(blocked.record.source, 'search:synthetic');

  assert.equal((await request('/api/records/99999')).status, 404);
  assert.equal((await request('/api/records/abc')).status, 404);

  const trace = await getJson<{ records: AuditRecord[] }>('/api/traces/trace-b');
  assert.deepEqual(
    trace.records.map((r) => r.reason),
    ['private destination'],
  );
  const encoded = await getJson<{ records: AuditRecord[] }>(
    `/api/traces/${encodeURIComponent('no such/trace')}`,
  );
  assert.deepEqual(encoded.records, []);
  assert.equal((await request('/api/traces/%E0%A4%A')).status, 400);

  const summary = await getJson<{
    counts: Record<string, number>;
    total: number;
    capped: boolean;
  }>('/api/summary');
  assert.deepEqual(summary.counts, { allowed: 253, blocked: 1, failed: 1 });
  assert.equal(summary.total, ENTRIES.length);
  assert.equal(summary.capped, false);
  const gate = await getJson<{ total: number }>('/api/summary?component=gate');
  assert.equal(gate.total, 2);

  const meta = await getJson<{
    providers: string[];
    destinations: string[];
    newest: { id: number; time: number };
  }>('/api/meta');
  assert.deepEqual(meta.providers, ['anthropic', 'openai', 'parallel']);
  assert.equal(meta.destinations[0], 'api.embed.example/v1/embeddings');
  assert.ok(meta.destinations.includes('10.0.0.1/admin'));
  assert.deepEqual(meta.newest, { id: ENTRIES.length, time: T0 + 10_249 });

  assert.equal((await request('/api/unknown')).status, 404);
  assert.equal((await request('/nope')).status, 404);
});

test('never changes the database file', async () => {
  const hash = () => createHash('sha256').update(readFileSync(dbPath)).digest('hex');
  const before = hash();
  await request('/api/records?q=x');
  await request('/api/records/1');
  await request('/api/summary');
  await request('/api/meta');
  await request('/api/updates?after=1&watch=1,2,99&decision=failed');
  await request('/api/records', { method: 'POST' });
  await request("/api/records?q=');DROP+TABLE+audit;--");
  assert.equal(hash(), before);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  assert.equal(
    (db.prepare('SELECT COUNT(*) AS n FROM audit').get() as { n: number }).n,
    ENTRIES.length,
  );
  db.close();
});

test('reports a missing database or table and recovers once it appears', async (t) => {
  const path = join(dir, 'later.sqlite');
  const viewer = createViewer(path);
  await new Promise<void>((resolve) => viewer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => viewer.close(resolve)));

  const page = await request('/', { target: viewer });
  assert.equal(page.status, 200);
  const missing = await request('/api/records', { target: viewer });
  assert.equal(missing.status, 503);
  assert.equal(JSON.parse(missing.body).error, 'unavailable');
  assert.doesNotMatch(missing.body, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  const empty = new DatabaseSync(path);
  empty.exec('CREATE TABLE other (x)');
  empty.close();
  const noTable = await request('/api/records', { target: viewer });
  assert.equal(noTable.status, 503);
  assert.match(JSON.parse(noTable.body).message, /no audit table/);

  const wrong = join(dir, 'wrong.sqlite');
  const db = new DatabaseSync(wrong);
  db.exec('CREATE TABLE audit (id INTEGER PRIMARY KEY, time INTEGER)');
  db.close();
  const wrongViewer = createViewer(wrong);
  await new Promise<void>((resolve) => wrongViewer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => wrongViewer.close(resolve)));
  const columns = await request('/api/meta', { target: wrongViewer });
  assert.equal(columns.status, 503);
  assert.match(JSON.parse(columns.body).message, /missing columns: trace/);

  rmSync(path);
  createDb(path, [entry({})]);
  const recovered = await request('/api/records', { target: viewer });
  assert.equal(recovered.status, 200);
  assert.equal(JSON.parse(recovered.body).records.length, 1);
  const emptyMeta = await request('/api/meta', { target: viewer });
  assert.equal(JSON.parse(emptyMeta.body).newest.id, 1);
});

test('the viewer identifies a demo even before the first simulated request', async (t) => {
  const path = join(dir, 'demo.sqlite');
  createDb(path, []);
  const target = createViewer(path, { demo: true });
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => target.close(resolve)));
  assert.equal(JSON.parse((await request('/api/meta', { target })).body).demo, true);
  assert.equal(JSON.parse((await request('/api/meta')).body).demo, false);
});

test('accepts just the configured HTTPS Serve origin and keeps foreign hosts and origins out', async (t) => {
  const host = 'machine.example.ts.net:4663';
  const origin = 'https://' + host;
  for (const input of [
    '*',
    'http://' + host,
    'https://*.example.ts.net',
    'https://example.org',
    origin + '/path',
    origin + '?key=secret',
    'https://user@' + host,
  ]) {
    assert.throws(() => createViewer(dbPath, { serveOrigin: input }));
  }
  assert.equal((await request('/', { headers: { host } })).status, 421);
  const target = createViewer(dbPath, { serveOrigin: origin });
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => target.close(resolve)));
  const status = async (headers: Record<string, string>) =>
    (await request('/api/meta', { target, headers })).status;
  assert.equal(await status({ host, origin, 'sec-fetch-site': 'same-origin' }), 200);
  assert.equal(await status({ host }), 200);
  assert.equal(await status({ host: 'machine.example.ts.net:8443' }), 421);
  assert.equal(await status({ host: 'other.example.ts.net:4663', 'x-forwarded-host': host }), 421);
  assert.equal(await status({ host, origin: 'http://' + host }), 403);
  assert.equal(await status({ host, 'sec-fetch-site': 'cross-site' }), 403);
  assert.equal(await status({ origin }), 403);
  assert.equal(await status({}), 200);
});

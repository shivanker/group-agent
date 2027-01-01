import { DatabaseSync } from 'node:sqlite';
import { providers } from '../../src/gate/providers.ts';
import { resolvePresets } from '../../src/shared/presets.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Audit, newTrace } from '../../src/gate/audit.ts';
import { Sources } from '../../src/gate/sources.ts';
import { gateServers } from '../../src/gate/server.ts';
import { maxOutgoing } from '../../src/shared/adapter.ts';
import { maxFiles, remoteGate } from '../../src/shared/gateway.ts';
import { callLocal, listenLocal } from '../../src/shared/rpc.ts';

test('the two gate sockets cannot exchange capabilities or add model-controlled endpoints', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-'));
  const audit = new Audit(':memory:', 1);
  const sources = new Sources(':memory:', 'group');
  const core = { token: 'c'.repeat(32), socketPath: join(dir, 'core') };
  const adapter = { token: 'a'.repeat(32), socketPath: join(dir, 'adapter') };
  const importer = { token: 'i'.repeat(32), socketPath: adapter.socketPath };
  const servers = gateServers({
    audit,
    sources,
    coreToken: core.token,
    adapterToken: adapter.token,
    importToken: importer.token,
    pages: true,
    search: false,
    fetchImportedLinks: false,
    models: () => ({
      complete: async ({ files }) => files?.[0]?.data.toString() ?? 'result',
      transcribe: async (data) => ({ text: data.toString() }),
      embed: async () => [0, 1],
    }),
    transport: async () => ({
      body: Buffer.from('public page'),
      status: 200,
      headers: { 'content-type': 'text/plain' },
    }),
  });
  t.after(() => {
    servers.core.close();
    servers.adapter.close();
    audit.close();
    sources.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await listenLocal(servers.core, core.socketPath);
  await listenLocal(servers.adapter, adapter.socketPath);
  const trace = newTrace();
  const client = remoteGate(core, trace);
  const url = 'https://example.com/approved';
  const post = {
    eventId: 'e1',
    messageId: 'm1',
    kind: 'message',
    timestamp: 1,
    groupId: 'group',
    origin: 'live',
    urls: [url],
  };
  await assert.rejects(callLocal(core, '/v1/post', post), { status: 403 });
  await assert.rejects(
    callLocal({ ...core, token: adapter.token }, '/v1/run', { op: 'page', url, trace }),
    { status: 403 },
  );
  await assert.rejects(callLocal(adapter, '/v1/run', { op: 'page', url, trace }), { status: 403 });
  await assert.rejects(callLocal(adapter, '/v1/post', { ...post, groupId: 'other' }), {
    status: 403,
  });
  await assert.rejects(callLocal(importer, '/v1/import', post), { status: 400 });
  await callLocal(importer, '/v1/import', { ...post, messageId: 'imported', origin: 'import' });
  await assert.rejects(client.read(url), { status: 403 });
  await callLocal(adapter, '/v1/post', post);
  assert.equal(await client.read(url), 'public page');
  await assert.rejects(client.search(['private']), { status: 403 });
  await assert.rejects(client.github({ repo: 'acme/widgets', query: 'overview' }), {
    status: 403,
  });
  await assert.rejects(callLocal(adapter, '/v1/check-reply', { trace, text: url + '2' }), {
    status: 403,
  });
  // The longest text that the transport sends can be checked, and no longer one.
  const long = (length: number) => ({ trace, text: 'x'.repeat(length) });
  await callLocal(adapter, '/v1/check-reply', long(maxOutgoing));
  await assert.rejects(callLocal(adapter, '/v1/check-reply', long(maxOutgoing + 1)), {
    status: 400,
  });
  const request = { role: 'quick', prompt: 'Q', system: 'S' } as const;
  for (const field of [
    { tools: [{ type: 'web_search' }] },
    { model: 'unconfigured' },
    { url },
    { headers: {} },
  ]) {
    await assert.rejects(
      callLocal(core, '/v1/run', { ...request, op: 'complete', trace, ...field }),
      { status: 400 },
    );
  }
  assert.equal(
    await client.complete({ ...request, files: [{ data: Buffer.from('abc'), mime: 'image/png' }] }),
    'abc',
  );
  assert.equal((await client.transcribe(Buffer.from('voice'), 'audio/mpeg')).text, 'voice');
  assert.deepEqual(await client.embed('embed'), [0, 1]);
});

test('the gate records preflight denials with their trace once, without the request body', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'deny-'));
  const path = join(dir, 'audit.sqlite');
  const audit = new Audit(path, 1);
  const reader = new DatabaseSync(path, { readOnly: true });
  const sources = new Sources(':memory:', 'group');
  const endpoint = { socketPath: join(dir, 'core'), token: 'c'.repeat(32) };
  const presets = resolvePresets({ TRANSCRIPTION_MODEL: 'off', EMBEDDING_MODEL: 'off' });
  const server = gateServers({
    audit,
    sources,
    coreToken: endpoint.token,
    adapterToken: 'a'.repeat(32),
    importToken: 'i'.repeat(32),
    pages: false,
    search: false,
    fetchImportedLinks: false,
    models: (trace) => providers({ audit, presets, keys: {} }, trace),
  });
  t.after(() => {
    server.core.close();
    reader.close();
    audit.close();
    sources.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await listenLocal(server.core, endpoint.socketPath);
  const trace = newTrace();
  const gate = remoteGate(endpoint, trace);
  await assert.rejects(gate.transcribe(Buffer.from('CANARY'), 'audio/mpeg'), { status: 403 });
  await assert.rejects(gate.embed('CANARY'), { status: 403 });
  await assert.rejects(gate.read('https://example.com/CANARY'), { status: 403 });
  await assert.rejects(gate.issue({ repo: 'acme/widgets', title: 'CANARY' }), { status: 403 });
  const request = { connection: 'code', method: 'GET', path: '/CANARY' } as const;
  await assert.rejects(gate.api(request), { status: 403 });
  await assert.rejects(gate.checkApi({ id: 'CANARY', ...request }), { status: 403 });
  await assert.rejects(gate.apiConnections(), { status: 403 });
  const rows = reader.prepare('SELECT * FROM audit ORDER BY id').all();
  assert.deepEqual(
    rows.map((r) => [r.operation, r.reason]),
    [
      ['transcribe', 'provider disabled'],
      ['embed', 'provider disabled'],
      ['page', 'page reading disabled'],
      ['issue', 'github disabled'],
      ['api', 'tool-permit disabled'],
      ['api-check', 'tool-permit disabled'],
      ['api-list', 'tool-permit disabled'],
    ],
  );
  assert.ok(rows.every((r) => r.trace === trace && r.decision === 'blocked'));
  assert.doesNotMatch(JSON.stringify(rows), /CANARY/);
});

test('a used-up budget refuses the smart model alone with its own status, until a day has passed', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 20) });
  const dir = mkdtempSync(join(tmpdir(), 'budget-'));
  const path = join(dir, 'audit.sqlite');
  const audit = new Audit(path, 30);
  const reader = new DatabaseSync(path, { readOnly: true });
  const ledger = join(dir, 'sources.sqlite');
  let sources = new Sources(ledger, 'group');
  const endpoint = { socketPath: join(dir, 'core'), token: 'c'.repeat(32) };
  const presets = resolvePresets({ SMART_PROVIDER: 'anthropic', QUICK_PROVIDER: 'anthropic' });
  const asked: string[] = [];
  const server = gateServers({
    audit,
    sources,
    coreToken: endpoint.token,
    adapterToken: 'a'.repeat(32),
    importToken: 'i'.repeat(32),
    pages: false,
    search: false,
    fetchImportedLinks: false,
    models: (trace) =>
      providers(
        {
          audit,
          presets,
          keys: { anthropic: 'key' },
          budget: { usd: 1, sources },
          transport: async (req) => {
            asked.push(JSON.parse(req.body!.toString()).model);
            // Half a dollar at the price of Opus 5.5.
            const body = {
              content: [{ type: 'text', text: 'Yes' }],
              stop_reason: 'end_turn',
              usage: { input_tokens: 0, output_tokens: 25_000 },
            };
            return { status: 200, headers: {}, body: Buffer.from(JSON.stringify(body)) };
          },
        },
        trace,
      ),
  });
  t.after(() => {
    server.core.close();
    reader.close();
    audit.close();
    sources.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await listenLocal(server.core, endpoint.socketPath);
  const trace = newTrace();
  const gate = remoteGate(endpoint, trace);
  const ask = (role: 'smart' | 'quick') => gate.complete({ role, system: 'S', prompt: 'CANARY' });
  await ask('smart');
  t.mock.timers.tick(3600_000);
  await ask('smart');
  // A restart keeps the count.
  sources.close();
  sources = new Sources(ledger, 'group');
  await assert.rejects(ask('smart'), { status: 429 });
  await ask('quick');
  assert.deepEqual(asked, ['claude-opus-5-5', 'claude-opus-5-5', 'claude-haiku-5-5']);
  const blocked = reader.prepare("SELECT * FROM audit WHERE decision='blocked'").all();
  assert.partialDeepStrictEqual(blocked, [
    { operation: 'complete', trace, reason: 'daily budget used up', status: null },
  ]);
  assert.equal(blocked.length, 1);
  assert.doesNotMatch(JSON.stringify(blocked), /CANARY/);
  // The first call is a day old, which leaves room for one more.
  t.mock.timers.tick(23 * 3600_000);
  await ask('smart');
  await assert.rejects(ask('smart'), { status: 429 });
});

test('one call holds the most frames of a video, or the largest PDF', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'large-'));
  const audit = new Audit(':memory:', 1);
  const sources = new Sources(':memory:', 'group');
  const endpoint = { socketPath: join(dir, 'core'), token: 'c'.repeat(32) };
  const server = gateServers({
    audit,
    sources,
    coreToken: endpoint.token,
    adapterToken: 'a'.repeat(32),
    importToken: 'i'.repeat(32),
    pages: false,
    search: false,
    fetchImportedLinks: false,
    models: () => ({
      complete: async ({ files }) =>
        files!.length + ' ' + files!.reduce((sum, file) => sum + file.data.length, 0),
      transcribe: async () => assert.fail(),
      embed: async () => assert.fail(),
    }),
  });
  t.after(() => {
    server.core.close();
    audit.close();
    sources.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await listenLocal(server.core, endpoint.socketPath);
  const gate = remoteGate(endpoint, newTrace());
  const request = { role: 'quick', system: 'S'.repeat(8000), prompt: 'Q'.repeat(100_000) } as const;
  // The core keeps the frames of a video under 20 MiB together.
  const size = Math.floor((20 * 1024 * 1024) / maxFiles);
  const files = Array.from({ length: maxFiles }, (_, i) => ({
    mime: 'image/jpeg',
    data: Buffer.alloc(size, i),
    label: 'frame at ' + i,
  }));
  assert.equal(await gate.complete({ ...request, files }), `${maxFiles} ${size * maxFiles}`);
  const pdf = { mime: 'application/pdf', data: Buffer.alloc(24 * 1024 * 1024, 1) };
  assert.equal(await gate.complete({ ...request, files: [pdf] }), '1 ' + pdf.data.length);
});

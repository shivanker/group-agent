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
import { remoteGate } from '../../src/shared/gateway.ts';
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

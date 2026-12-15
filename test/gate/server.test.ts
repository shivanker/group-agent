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

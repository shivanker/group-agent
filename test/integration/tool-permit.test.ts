// An API request from a tag to its outcome, through the production core, gate and their socket.
// Only the gate's network transport is replaced, by a fake of tool-permit's MCP endpoint.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { checkCalls } from '../../src/core/api.ts';
import { runNext, traceFor } from '../../src/core/worker.ts';
import { Audit } from '../../src/gate/audit.ts';
import { gateServers } from '../../src/gate/server.ts';
import { Sources } from '../../src/gate/sources.ts';
import { remoteGate } from '../../src/shared/gateway.ts';
import { listenLocal } from '../../src/shared/rpc.ts';
import { features, memoryFor, question } from '../core/fixtures.ts';
import { agentKey, fakePermit, permitUrl, toolResult } from '../gate/fake-permit.ts';

test('a held request is sent once, approved later and reported, with the key only in the gate', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'permit-loop-'));
  const audit = new Audit(join(dir, 'audit.sqlite'), 1);
  const sources = new Sources(':memory:', 'unit-test');
  const endpoint = { token: 'c'.repeat(32), socketPath: join(dir, 'core') };
  const id = '0b9d7c1e-0000-4000-8000-000000000001';
  let approved = false;
  const permit = fakePermit(({ name }) =>
    name === 'check_call' && approved
      ? toolResult('HTTP 200\ncontent-type: application/json\n\n{"merged":true}', {
          id,
          status: 'succeeded',
        })
      : toolResult('The owner had not decided.', { id, status: 'pending' }),
  );
  const prompts: string[] = [];
  const script = [
    '{"action":"api_request","connection":"code","method":"PUT","path":"/repos/acme/widgets/pulls/7/merge","json":{"sha":"abc"}}',
    '{"action":"answer","text":"I asked the owner to approve merging 7."}',
    '{"action":"answer","text":"Pull request 7 is merged."}',
  ];
  const servers = gateServers({
    audit,
    sources,
    coreToken: endpoint.token,
    adapterToken: 'a'.repeat(32),
    importToken: 'i'.repeat(32),
    pages: false,
    search: false,
    fetchImportedLinks: false,
    permit: { url: new URL(permitUrl), key: agentKey },
    transport: permit.transport,
    models: () => ({
      complete: async ({ system, prompt }) => {
        prompts.push(system + prompt);
        return script.shift()!;
      },
      transcribe: async () => assert.fail(),
      embed: async () => assert.fail(),
    }),
  });
  t.after(() => {
    servers.core.close();
    audit.close();
    sources.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await listenLocal(servers.core, endpoint.socketPath);

  const memory = memoryFor(t);
  const said: string[] = [];
  const gate = (trace: string) => remoteGate(endpoint, trace);
  const options = {
    memory,
    gate,
    features: { ...features, api: true },
    adapter: {
      media: async () => assert.fail(),
      reply: async (_: string, text: string) => void said.push('reply: ' + text),
      post: async (text: string) => void said.push('post: ' + text),
    },
  };
  const asked = question(1, '@123456789 merge pull request 7');
  memory.ingest(asked);
  const trace = traceFor({ id: 1, kind: 'reply', event: asked, attempts: 1, generation: 0 });
  assert.ok(await runNext(options));
  await checkCalls(memory, () => gate(trace));
  assert.equal(await runNext(options), false);
  approved = true;
  await checkCalls(memory, () => gate(trace));
  assert.ok(await runNext(options));
  assert.equal(await runNext(options), false);

  assert.deepEqual(said, [
    'reply: I asked the owner to approve merging 7.',
    'post: Pull request 7 is merged.',
  ]);
  assert.deepEqual(
    permit.calls.map((call) => call.name),
    ['code__request', 'check_call', 'check_call'],
  );
  const reader = new DatabaseSync(join(dir, 'audit.sqlite'), { readOnly: true });
  const rows = reader.prepare("SELECT * FROM audit WHERE provider='tool-permit'").all();
  reader.close();
  // One trace leads from the question to its outcome.
  assert.deepEqual(
    rows.map((row) => [row.operation, row.trace === trace]),
    ['api-list', 'api', 'api-check', 'api-check'].map((operation) => [operation, true]),
  );
  for (const text of [...prompts, ...said]) assert.ok(!text.includes(agentKey));
  for (const file of readdirSync(dir).filter((name) => name.startsWith('audit')))
    assert.ok(!readFileSync(join(dir, file)).includes(agentKey));
});

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Audit, newTrace } from '../../src/gate/audit.ts';
import type { Transport } from '../../src/gate/network.ts';
import { apiConnections, checkApi, requestApi } from '../../src/gate/permit.ts';
import { operation } from '../../src/shared/gateway.ts';
import { parsePermitUrl } from '../../src/shared/permit.ts';
import { agentKey, fakePermit, permitUrl, toolResult } from './fake-permit.ts';

const id = '0b9d7c1e-0000-4000-8000-000000000001';
function policyFor(t: TestContext, transport: Transport, key = agentKey) {
  const dir = mkdtempSync(join(tmpdir(), 'permit-'));
  const path = join(dir, 'audit.sqlite');
  const audit = new Audit(path, 1);
  const reader = new DatabaseSync(path, { readOnly: true });
  t.after(() => {
    reader.close();
    audit.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const rows = () => reader.prepare('SELECT * FROM audit ORDER BY id').all();
  return { policy: { audit, transport, permit: { url: new URL(permitUrl), key } }, rows };
}
const read = { connection: 'code', method: 'GET', path: '/user/repos?q=PRIVATE' } as const;

test('only one https address with a profile is accepted', () => {
  assert.equal(parsePermitUrl(permitUrl), permitUrl);
  assert.equal(parsePermitUrl(''), undefined);
  assert.equal(parsePermitUrl(), undefined);
  for (const bad of [
    'http://permit.example.com/mcp/home',
    'https://permit.example.com/',
    'https://permit.example.com/mcp/home/',
    'https://permit.example.com/mcp/home?x=1',
    'https://permit.example.com:8443/mcp/home',
    'https://user@permit.example.com/mcp/home',
    'https://permit/mcp/home',
    'https://100.64.0.1/mcp/home',
  ])
    assert.throws(() => parsePermitUrl(bad), /Invalid TOOL_PERMIT_URL/, bad);
});

test('lists the request tools as connections and asks again only after a minute', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 20) });
  const permit = fakePermit(() => assert.fail());
  const { policy, rows } = policyFor(t, permit.transport);
  const expected = [
    { name: 'aws', description: 'Sends one request to AWS.' },
    { name: 'code', description: 'Sends one request to api.github.com.' },
  ];
  assert.deepEqual(await apiConnections(policy, newTrace()), expected);
  t.mock.timers.tick(59_000);
  assert.deepEqual(await apiConnections(policy, newTrace()), expected);
  assert.equal(permit.lists(), 1);
  t.mock.timers.tick(1000);
  await apiConnections(policy, newTrace());
  assert.equal(permit.lists(), 2);
  assert.deepEqual(
    rows().map((r) => [r.operation, r.method, r.destination]),
    Array(2).fill(['api-list', 'POST', 'https://permit.example.com/…']),
  );
});

test('a request and a check reach one address, and the audit names only what was asked', async (t) => {
  const permit = fakePermit(({ name }) =>
    name === 'check_call'
      ? toolResult('HTTP 201\n\nANSWER', { id, status: 'succeeded' })
      : toolResult('The owner had not decided.', { id, status: 'pending' }),
  );
  const { policy, rows } = policyFor(t, permit.transport);
  const trace = newTrace();
  const request = {
    connection: 'aws',
    method: 'DELETE',
    path: '/things/7?key=PRIVATE',
    host: 'ec2.eu-west-1.amazonaws.com',
    headers: { 'x-amz-target': 'Things.Delete' },
    json: { note: 'BODY' },
  } as const;
  assert.deepEqual(await requestApi(policy, trace, request), {
    id,
    status: 'pending',
    text: 'The owner had not decided.',
  });
  const label = { connection: 'aws', method: 'DELETE', path: request.path } as const;
  assert.deepEqual(await checkApi(policy, trace, { id, ...label }), {
    id,
    status: 'succeeded',
    text: 'HTTP 201\n\nANSWER',
  });
  const { connection: _connection, ...fields } = request;
  assert.deepEqual(permit.calls, [
    { name: 'aws__request', arguments: fields },
    { name: 'check_call', arguments: { id } },
  ]);
  // tool-permit may hold either for 45 seconds.
  assert.deepEqual(
    permit.sent.map((req) => req.timeoutMs),
    [55_000, 55_000],
  );
  assert.partialDeepStrictEqual(
    rows(),
    ['api', 'api-check'].map((operation) => ({
      operation,
      trace,
      method: 'DELETE',
      provider: 'tool-permit',
      destination: 'permit.example.com → aws /things/7',
      decision: 'allowed',
      status: 200,
    })),
  );
  assert.doesNotMatch(JSON.stringify(rows()), /PRIVATE|BODY|ANSWER|owner|tpk_/);
});

test('a refusal that stored no call says why, and an answer that cannot be read is an error', async (t) => {
  let result: unknown = toolResult('The path holds "//". Nothing was stored.', undefined, true);
  const permit = fakePermit(() => result);
  const { policy, rows } = policyFor(t, permit.transport);
  assert.deepEqual(await requestApi(policy, newTrace(), read), {
    status: 'refused',
    text: 'The path holds "//". Nothing was stored.',
  });
  // Neither a result without its call nor a broken state may pass for an outcome.
  for (const bad of [
    toolResult('HTTP 200'),
    { ...toolResult('HTTP 200'), _meta: { 'tool-permit/call': { id } } },
    {},
  ]) {
    result = bad;
    await assert.rejects(requestApi(policy, newTrace(), read));
    assert.equal(rows().at(-1)!.decision, 'failed');
  }
  const big = { ...read, method: 'POST', json: 'x'.repeat(256 * 1024) } as const;
  assert.deepEqual(await requestApi(policy, newTrace(), big), {
    status: 'refused',
    text: 'HTTP 413: Request too large: at most 256 KiB',
  });
  const wrong = policyFor(t, permit.transport, 'tpk_' + 'x'.repeat(43)).policy;
  assert.deepEqual(await requestApi(wrong, newTrace(), read), {
    status: 'refused',
    text: 'HTTP 401: Unauthorized',
  });
  await assert.rejects(apiConnections(wrong, newTrace()));
  // A server error can come after the request was passed on.
  const down: Transport = async () => ({ status: 503, headers: {}, body: Buffer.from('{}') });
  await assert.rejects(requestApi({ ...policy, transport: down }, newTrace(), read));
});

test('a long answer is cut to the room of the caller, with a note before it', async (t) => {
  const long = 'HTTP 200\n\n' + '"quoted"\n'.repeat(60_000);
  const permit = fakePermit(() => toolResult(long, { id, status: 'succeeded' }));
  const { policy } = policyFor(t, permit.transport);
  for (const [room, answer] of [
    [100_000, await requestApi(policy, newTrace(), read)],
    [12_000, await requestApi(policy, newTrace(), read, 12_000)],
    [1000, await checkApi(policy, newTrace(), { id, ...read }, 1000)],
  ] as const) {
    const [note, ...rest] = answer.text.split('\n');
    const shown = rest.join('\n');
    assert.equal(
      note,
      `[Cut to fit: these are the first ${shown.length} of ${long.length} characters. Ask for less at a time to see the rest.]`,
    );
    assert.ok(long.startsWith(shown) && shown.length > room / 2);
    assert.ok(JSON.stringify(answer).length <= room);
  }
});

test('the core can name a connection and a request but no other tool, address or credential field', () => {
  const trace = 'a'.repeat(32);
  const ok = (fields: object) => operation.safeParse({ op: 'api', trace, ...fields }).success;
  assert.ok(ok(read));
  for (const extra of [
    { connection: 'mail__send_message' },
    { method: 'CONNECT' },
    { url: 'https://example.com' },
    { name: 'check_call' },
    { key: 'x' },
  ])
    assert.equal(ok({ ...read, ...extra }), false, JSON.stringify(extra));
});

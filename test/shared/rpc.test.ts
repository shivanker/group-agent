import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { rpcServer, callLocal, listenLocal, authorized, RpcError } from '../../src/shared/rpc.ts';

test('RPC confines requests to authenticated, bounded operations and omits raw failures', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rpc-'));
  const endpoint = { token: 'a'.repeat(32), socketPath: join(dir, 'test.sock') };
  const server = rpcServer({
    '/echo': { token: endpoint.token, limit: 16, run: (x) => x },
    '/binary': { token: endpoint.token, run: () => Buffer.from([1, 2, 3]) },
    '/bad': {
      token: endpoint.token,
      run: () => {
        throw new Error('secret');
      },
    },
  });
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await listenLocal(server, endpoint.socketPath);
  assert.equal(statSync(endpoint.socketPath).mode & 0o777, 0o600);
  assert.equal(authorized('Bearer x', 'x'), false);
  assert.deepEqual(await callLocal(endpoint, '/echo', { x: 1 }), { x: 1 });
  assert.deepEqual(
    await callLocal(endpoint, '/binary', null, { binary: true }),
    Buffer.from([1, 2, 3]),
  );
  for (const [path, status] of [
    ['/unknown', 403],
    ['/echo', 413],
    ['/bad', 500],
  ] as const) {
    await assert.rejects(
      callLocal(endpoint, path, 'secret'.repeat(100)),
      (e) => e instanceof RpcError && e.status === status && !e.message.includes('secret'),
    );
  }
  await assert.rejects(callLocal({ ...endpoint, token: 'b'.repeat(32) }, '/echo', {}), {
    status: 403,
  });
  await assert.rejects(callLocal(endpoint, '/binary', null, { binary: true, limit: 1 }), {
    status: 413,
  });
  const existing = join(dir, 'file');
  writeFileSync(existing, 'keep');
  await assert.rejects(listenLocal(server, existing), /non-socket/);
});

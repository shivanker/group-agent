import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { rpcServer, callLocal, listenLocal, authorized, RpcError } from '../../src/shared/rpc.ts';

function socketFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'rpc-'));
  const endpoint = { token: 'a'.repeat(32), socketPath: join(dir, 's') };
  const owner = rpcServer({ '/check': { token: endpoint.token, run: () => 'owner' } });
  const other = rpcServer({});
  t.after(() => {
    owner.close();
    other.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, endpoint, owner, other };
}

function childListener(path: string, script: string) {
  const rpc = new URL('../../src/shared/rpc.ts', import.meta.url);
  const code = `
    import assert from 'node:assert/strict';
    import { listenLocal, rpcServer } from '${rpc.href}';
    const start = () => listenLocal(rpcServer({}), process.argv[1]);
    ${script}
  `;
  return spawnSync(process.execPath, ['--input-type=module', '-e', code, path], {
    encoding: 'utf8',
    timeout: 5000,
  });
}

test('a socket stays exclusively owned across local and cross-process collisions until close', async (t) => {
  const { dir, endpoint, owner, other } = socketFixture(t);
  const { socketPath } = endpoint;
  await listenLocal(owner, socketPath);
  assert.equal(statSync(socketPath + '.lock').mode & 0o777, 0o600);
  await assert.rejects(listenLocal(other, socketPath), /locked/);
  // A different path to the same directory must lock the same inode, even
  // after the failed in-process opener closed its SQLite connection.
  symlinkSync(dir, join(dir, 'mount'));
  const child = childListener(join(dir, 'mount', 's'), 'await assert.rejects(start(), /locked/);');
  assert.equal(child.status, 0, child.stderr);
  assert.equal(await callLocal(endpoint, '/check', null), 'owner');
  owner.close();
  await once(owner, 'close');
  await listenLocal(other, socketPath);
  await assert.rejects(callLocal(endpoint, '/check', null), { status: 403 });
});

test('SIGKILL leaves a stale socket that a new owner can recover', async (t) => {
  const { endpoint, owner } = socketFixture(t);
  const child = childListener(
    endpoint.socketPath,
    "await start(); process.kill(process.pid, 'SIGKILL');",
  );
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  assert.ok(statSync(endpoint.socketPath).isSocket());
  await listenLocal(owner, endpoint.socketPath);
  assert.equal(await callLocal(endpoint, '/check', null), 'owner');
});

test('cancelled startup frees its lock and overlong paths cannot alias a bound socket', async (t) => {
  const { endpoint, owner, other } = socketFixture(t);
  const path = endpoint.socketPath + 's'.repeat(107 - Buffer.byteLength(endpoint.socketPath));
  const starting = listenLocal(owner, path);
  owner.close();
  await assert.rejects(starting, /closed during startup/);
  await listenLocal(other, path);
  await assert.rejects(listenLocal(owner, path + 's'), /Invalid Unix socket path/);
  assert.ok(statSync(path).isSocket());
});

test('a live listener without a sidecar is preserved and a failed start releases its lock', async (t) => {
  const { endpoint, owner, other } = socketFixture(t);
  owner.listen(endpoint.socketPath);
  await once(owner, 'listening');
  await assert.rejects(listenLocal(other, endpoint.socketPath), /already in use/);
  assert.equal(await callLocal(endpoint, '/check', null), 'owner');
  owner.close();
  await once(owner, 'close');
  await listenLocal(other, endpoint.socketPath);
});

test('socket and lock paths reject symlinks and leave unrelated files untouched', async (t) => {
  const { dir, endpoint, owner } = socketFixture(t);
  const file = join(dir, 'keep');
  writeFileSync(file, 'untouched');
  symlinkSync(file, endpoint.socketPath);
  await assert.rejects(listenLocal(owner, endpoint.socketPath), /non-socket/);
  const otherPath = join(dir, 'other');
  symlinkSync(file, otherPath + '.lock');
  await assert.rejects(listenLocal(owner, otherPath), /Unsafe socket lock/);
  assert.equal(readFileSync(endpoint.socketPath, 'utf8'), 'untouched');
});

test(
  'RPC reports each rejection before dispatch once, without payloads or handler failures',
  { timeout: 5000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'rpc-'));
    const token = 'a'.repeat(32);
    const socketPath = join(dir, 's');
    const denials: unknown[][] = [];
    let calls = 0;
    const server = rpcServer(
      {
        '/run': {
          token,
          limit: 8,
          run: () => {
            calls++;
            throw new RpcError(400);
          },
        },
      },
      (...args) => denials.push(args),
    );
    let tunnels = 0;
    server.on('connect', (_req, socket) => {
      tunnels++;
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    });
    t.after(() => {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    });
    await listenLocal(server, socketPath);

    async function send(status: number, headers: string, body = '', method = 'POST /run') {
      const client = connect(socketPath);
      client.write(
        `${method} HTTP/1.1\r\nHost: local\r\nAuthorization: Bearer ${token}\r\n${headers}\r\n\r\n${body}`,
      );
      let response = '';
      for await (const chunk of client) response += chunk;
      assert.ok(response.startsWith(`HTTP/1.1 ${status} `), response);
      const payload = response.slice(response.indexOf('\r\n\r\n') + 4);
      assert.ok(payload === '' || payload === '0\r\n\r\n');
    }

    const json = 'Content-Type: application/json\r\n';
    await send(
      403,
      json + 'Connection: Upgrade\r\nUpgrade: websocket\r\nContent-Length: 4',
      'null',
    );
    assert.equal(denials.length, 1);
    await send(415, 'Content-Type: text/plain\r\nContent-Length: 4', 'null');
    assert.equal(denials.length, 2);
    await send(400, json + 'Content-Length: 6', 'secret');
    assert.equal(denials.length, 3);
    await send(413, json + 'Content-Length: 9');
    assert.equal(denials.length, 4);
    // Do not finish the stream. Crossing the limit must be enough to reject.
    await send(413, json + 'Transfer-Encoding: chunked', '5\r\n12345\r\n4\r\n6789\r\n');
    assert.equal(denials.length, 5);
    await send(403, 'Content-Length: 0', '', 'GET /run');
    assert.equal(denials.length, 6);
    assert.equal(calls, 0);
    await send(400, json + 'Content-Length: 4', 'null');
    assert.equal(calls, 1);
    await send(403, 'Connection: close', '', 'CONNECT example.invalid:443');
    assert.equal(tunnels, 1);
    assert.deepEqual(denials, [[], [], [], [], [], []]);
  },
);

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

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { createServer as echoServer, connect, type Socket } from 'node:net';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { attachTunnel } from '../../src/gate/tunnel.ts';
import { Audit } from '../../src/gate/audit.ts';
import { listenLocal } from '../../src/shared/rpc.ts';

test(
  'only authenticated WhatsApp tunnels can open and encrypted bytes never enter the log',
  { timeout: 5000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'tunnel-'));
    const file = join(dir, 'audit.sqlite');
    const audit = new Audit(file, 1);
    const reader = new DatabaseSync(file, { readOnly: true });
    const token = 't'.repeat(32);
    const target = echoServer((peer) => peer.pipe(peer));
    target.listen(join(dir, 'echo'));
    await once(target, 'listening');
    let count = 0;
    async function open(url: URL): Promise<Socket> {
      count++;
      if (url.hostname === 'mmg.whatsapp.net') throw new Error('connection failed');
      const socket = connect(join(dir, 'echo'));
      await once(socket, 'connect');
      return socket;
    }
    const core = createServer(),
      adapter = createServer();
    attachTunnel(core, audit, undefined, open);
    attachTunnel(adapter, audit, token, open);
    await listenLocal(core, join(dir, 'core'));
    await listenLocal(adapter, join(dir, 'adapter'));
    t.after(() => {
      core.close();
      adapter.close();
      target.close();
      reader.close();
      audit.close();
      rmSync(dir, { recursive: true, force: true });
    });
    async function attempt(name: string, authority: string, secret = token) {
      const req = request({
        socketPath: join(dir, name),
        agent: false,
        method: 'CONNECT',
        path: authority,
        headers: { 'proxy-authorization': 'Bearer ' + secret },
      });
      req.end();
      const [res, stream] = await once(req, 'connect');
      if (res.statusCode === 200) {
        stream.write('opaque secret payload');
        const [data] = await once(stream, 'data');
        assert.equal(data.toString(), 'opaque secret payload');
      }
      stream.end();
      stream.resume();
      await once(stream, 'close');
      return res.statusCode;
    }
    assert.equal(await attempt('adapter', 'arbitrary.example.com:443'), 403);
    assert.equal(await attempt('adapter', 'web.whatsapp.com:443', 'bad'), 403);
    assert.equal(await attempt('core', 'web.whatsapp.com:443'), 403);
    assert.equal(await attempt('adapter', 'web.whatsapp.com:80'), 403);
    assert.equal(await attempt('adapter', 'mmg.whatsapp.net:443'), 502);
    assert.equal(await attempt('adapter', 'web.whatsapp.com:443'), 200);
    assert.equal(count, 2);
    const rows = reader.prepare('SELECT * FROM audit ORDER BY id').all();
    assert.deepEqual(
      rows.map((row) => row.status),
      [403, 403, 403, 403, 502, 200],
    );
    assert.doesNotMatch(JSON.stringify(rows), /secret|opaque|tttttt/);
    assert.equal(rows.at(-1)?.bytesOut, 21);
    assert.equal(rows.at(-1)?.bytesIn, 21);
  },
);

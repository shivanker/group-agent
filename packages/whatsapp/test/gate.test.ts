import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { get, type Agent } from 'node:https';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  DEFAULT_CONNECTION_CONFIG,
  downloadContentFromMessage,
  initAuthCreds,
  makeWASocket,
} from 'baileys';
import { GateAgent, mediaHost, socketHost } from '../src/gate.ts';

async function gate(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wa-gate-'));
  const path = join(dir, 'gate.sock');
  const server = createServer();
  server.listen(path);
  await once(server, 'listening');
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  // A change in Baileys' proxy hooks must fail this test without going online.
  const connect = Socket.prototype.connect;
  t.mock.method(Socket.prototype, 'connect', function (this: Socket, ...args: unknown[]) {
    const options = Array.isArray(args[0]) ? args[0][0] : args[0];
    assert.equal(options?.path, path);
    return Reflect.apply(connect, this, args);
  });
  return { path, server };
}

function request(agent: Agent, host: string) {
  return new Promise((resolve, reject) => {
    get('https://' + host, { agent }, resolve).on('error', reject);
  });
}

test('CONNECT pins the host and port, authenticates to the Unix gate and starts TLS inside it', async (t) => {
  const { path, server } = await gate(t);
  const agent = new GateAgent(path, 'test-only', mediaHost);
  t.after(() => agent.destroy());
  let count = 0;
  server.on('connect', (req, socket) => {
    count++;
    assert.equal(req.url, 'mmg.whatsapp.net:443');
    assert.equal(req.headers.host, req.url);
    assert.equal(req.headers['proxy-authorization'], 'Bearer test-only');
    socket.once('data', (chunk) => {
      assert.equal(chunk[0], 22); // TLS handshake record
      assert.ok(chunk.includes(mediaHost));
      assert.ok(!chunk.includes('test-only'));
      socket.destroy();
    });
    socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
  });
  for (const host of [
    socketHost,
    'mmg.whatsapp.net.example',
    'mmg.whatsapp.net:444',
    '127.0.0.1',
  ]) {
    await assert.rejects(request(agent, host), /tunnel unavailable/);
  }
  assert.equal(count, 0);
  await assert.rejects(request(agent, mediaHost));
  assert.equal(count, 1);
});

test('installed Baileys websocket and media paths reach only the local denying gate', async (t) => {
  const { path, server } = await gate(t);
  const destinations: string[] = [];
  server.on('connect', (req, socket) => {
    destinations.push(req.url!);
    assert.equal(req.headers['proxy-authorization'], 'Bearer test-only');
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  const agent = new GateAgent(path, 'test-only', socketHost);
  const media = new GateAgent(path, 'test-only', mediaHost);
  const logger = DEFAULT_CONNECTION_CONFIG.logger.child({});
  logger.level = 'silent';
  const sock = makeWASocket({
    logger,
    autoConnect: false,
    reconnect: false,
    auth: { creds: initAuthCreds(), keys: { get: () => ({}), set: () => {} } },
    agent,
    fetchAgent: media,
  });
  t.after(async () => {
    agent.destroy();
    media.destroy();
    await sock.destroy();
  });
  await assert.rejects(sock.connect());
  await assert.rejects(
    downloadContentFromMessage({ mediaKey: Buffer.alloc(32), directPath: '/fake' }, 'audio', {
      agent: media,
    }),
    /tunnel unavailable/,
  );
  assert.deepEqual(destinations, ['web.whatsapp.com:443', 'mmg.whatsapp.net:443']);
});

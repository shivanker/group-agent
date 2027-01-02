import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { createServer, type RequestListener } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import test, { type TestContext } from 'node:test';
import { TooLarge } from '../../../src/shared/adapter.ts';
import { gowaClient, readMedia } from '../src/client.ts';

const config = {
  deviceId: 'test+device',
  auth: 'local:test',
  self: '123@s.whatsapp.net',
  groupId: '987-654@g.us',
};
const status = {
  is_connected: true,
  is_logged_in: true,
  device_id: config.deviceId,
  jid: '123:7@s.whatsapp.net',
};
const success = (results: unknown) => JSON.stringify({ code: 'SUCCESS', results });

async function standby(t: TestContext, handler: RequestListener) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  t.after(() => server[Symbol.asyncDispose]());
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return gowaClient({ ...config, port: addr.port });
}

test('status requires the connected, logged-in device and the same phone identity', async (t) => {
  let response = success(status);
  const client = await standby(t, (req, res) => {
    assert.equal(req.method, 'GET');
    assert.equal(req.url, '/app/status');
    assert.equal(req.headers.authorization, 'Basic ' + Buffer.from(config.auth).toString('base64'));
    assert.equal(req.headers['x-device-id'], 'test%2Bdevice');
    res.end(response);
  });
  assert.equal(await client.ready(), true);
  for (const change of [
    { is_connected: false },
    { is_logged_in: 'true' },
    { device_id: 'other' },
    { jid: '123@lid' },
    { jid: '456@s.whatsapp.net' },
    { jid: undefined },
  ]) {
    response = success({ ...status, ...change });
    assert.equal(await client.ready(), false);
  }
  response = 'invalid json';
  assert.equal(await client.ready(), false);
});

test('one plain group reply preserves approved links and needs no quote acknowledgement', async (t) => {
  const text = 'See https://example.org/@user?x=%40123&y=abc ✓';
  const posts: unknown[] = [];
  const client = await standby(t, async (req, res) => {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/send/message');
    assert.equal(req.headers.authorization, 'Basic ' + Buffer.from(config.auth).toString('base64'));
    assert.equal(req.headers['x-device-id'], 'test%2Bdevice');
    assert.equal(req.headers['content-type'], 'application/json');
    posts.push(await json(req));
    res.end(success({ message_id: 'sent' }));
  });
  await client.send('original', text);
  for (const unsafe of ['@12345', 'a@1b', 'https://example.org/@123']) {
    await assert.rejects(client.send('original', unsafe));
  }
  assert.deepEqual(posts, [{ phone: config.groupId, message: text, reply_message_id: 'original' }]);
  assert.throws(() => gowaClient({ ...config, port: 1, groupId: config.self }));
  // A direct chat is named by the other person's phone JID, never by a device, LID or the account.
  assert.ok(gowaClient({ ...config, port: 1, groupId: '456@s.whatsapp.net' }));
  for (const groupId of ['456:2@s.whatsapp.net', '456@lid', 'a456@s.whatsapp.net', '456@c.us'])
    assert.throws(() => gowaClient({ ...config, port: 1, groupId }));
});

test('failed, redirected and ambiguous sends are never replayed', async (t) => {
  let calls = 0;
  const client = await standby(t, (req, res) => {
    calls++;
    switch (calls) {
      case 1:
        return res.writeHead(307, { location: '/other' }).end(success({ message_id: 'sent' }));
      case 2:
        return res.end(JSON.stringify({ code: 'ERROR', results: { message_id: 'sent' } }));
      case 3:
        return res.end(success({}));
      case 4:
        return req.socket.destroy();
      default:
        return res.end(success({ message_id: 'unexpected' }));
    }
  });
  for (let i = 1; i <= 4; i++) {
    await assert.rejects(client.send('original', 'text'));
    assert.equal(calls, i);
  }
});

test('media requires a single regular file with matching base64 SHA256 and bounded size', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gowa-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'media');
  await mkdir(dir);
  const bytes = Buffer.from([0, 1, 255]);
  const ref = { path: 'photo.jpg', sha256: createHash('sha256').update(bytes).digest('base64') };
  const file = join(dir, ref.path);
  await writeFile(file, bytes);
  const limit = 1024;
  assert.deepEqual(await readMedia(dir, ref, limit), bytes);
  await assert.rejects(readMedia(dir, { ...ref, sha256: ref.sha256.slice(0, -1) }, limit));
  await symlink(file, join(dir, 'link'));
  await symlink(dir, join(root, 'alias'));
  await assert.rejects(readMedia(join(root, 'alias'), ref, limit));
  for (const path of [
    'link',
    '.',
    '..',
    file,
    './photo.jpg',
    '../media/photo.jpg',
    'a/../photo.jpg',
  ]) {
    await assert.rejects(readMedia(dir, { ...ref, path }, limit));
  }
  await truncate(file, limit);
  await assert.rejects(readMedia(dir, ref, limit), /Invalid GOWA media content/);
  await truncate(file, limit + 1);
  await assert.rejects(readMedia(dir, ref, limit), TooLarge);
});

test('a reaction names one message of the group, whatever its ID holds', async (t) => {
  const posts: unknown[] = [];
  const client = await standby(t, async (req, res) => {
    posts.push([req.method, req.url, await json(req)]);
    res.end(success({ message_id: 'sent', status: 'Reaction sent' }));
  });
  await client.react('ABC123', '👀');
  await client.react('../send?x', '');
  assert.deepEqual(posts, [
    ['POST', '/message/ABC123/reaction', { phone: config.groupId, emoji: '👀' }],
    ['POST', '/message/..%2Fsend%3Fx/reaction', { phone: config.groupId, emoji: '' }],
  ]);
});

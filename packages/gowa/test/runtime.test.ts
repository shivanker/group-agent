import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import test, { type TestContext } from 'node:test';
import { adapterClient } from '../../../src/runtime/adapter.ts';
import { eventSchema, type ChatEvent } from '../../../src/shared/event.ts';
import { postFromEvent } from '../../../src/shared/provenance.ts';
import { callLocal, listenLocal, rpcServer, type Endpoint } from '../../../src/shared/rpc.ts';
import { startGowa } from '../src/runtime.ts';

const groupId = '123-45@g.us';
const self = '44@s.whatsapp.net';
const deviceId = 'slot';
const secret = 'a'.repeat(64);
const trace = 'b'.repeat(32);
const sender = '99@s.whatsapp.net';

async function setup(t: TestContext, chat = groupId) {
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const dataDir = await mkdtemp(join(tmpdir(), 'gowa-runtime-'));
  cleanup.defer(() => rm(dataDir, { recursive: true, force: true }));
  const mediaDir = join(dataDir, 'media');
  await mkdir(mediaDir);
  const endpoint = (name: string): Endpoint => ({
    socketPath: join(dataDir, name + '.sock'),
    token: name.repeat(16),
  });
  const core = endpoint('core');
  const gate = endpoint('gate');
  const adapter = endpoint('adapter');
  const posts: unknown[] = [];
  const checks: unknown[] = [];
  const events: ChatEvent[] = [];
  const gateServer = cleanup.use(
    rpcServer({
      '/v1/post': { token: gate.token, run: (body) => posts.push(body) },
      '/v1/check-reply': { token: gate.token, run: (body) => checks.push(body) },
    }),
  );
  const coreServer = cleanup.use(
    rpcServer({
      '/v1/events': { token: core.token, run: (body) => events.push(eventSchema.parse(body)) },
    }),
  );
  await listenLocal(gateServer, gate.socketPath);
  await listenLocal(coreServer, core.socketPath);

  const calls: string[] = [];
  const sent: unknown[] = [];
  const reactions: unknown[] = [];
  let reacting = true;
  const http = cleanup.use(
    createServer(async (req, res) => {
      calls.push(`${req.method} ${req.url}`);
      const status = { device_id: deviceId, jid: self, is_connected: true, is_logged_in: true };
      if (req.method === 'GET' && req.url === '/app/status') {
        res.end(JSON.stringify({ code: 'SUCCESS', results: status }));
      } else if (req.method === 'POST' && req.url === '/send/message') {
        sent.push(await json(req));
        res.end(JSON.stringify({ code: 'SUCCESS', results: { message_id: 'sent' } }));
      } else if (req.method === 'POST' && req.url?.endsWith('/reaction')) {
        reactions.push([req.url.split('/')[2], await json(req)]);
        if (reacting) res.end(JSON.stringify({ code: 'SUCCESS', results: {} }));
      } else res.writeHead(404).end();
    }),
  );
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const address = http.address();
  assert.ok(address && typeof address === 'object');
  const options = {
    groupId: chat,
    self,
    deviceId,
    port: address.port,
    auth: 'test:local',
    webhookPort: 0,
    secret,
    maxMediaBytes: 1024,
    dataDir,
    mediaDir,
    core,
    gate,
    adapter,
  };
  let runtime: Awaited<ReturnType<typeof startGowa>> | undefined;
  async function stop() {
    await runtime?.close();
    runtime = undefined;
  }
  cleanup.defer(stop);

  async function start(mode: 'intake' | 'live', schedules = false) {
    runtime = await startGowa({ ...options, mode, schedules });
    const url = `http://127.0.0.1:${runtime.port}/gowa/webhook`;
    return async (fields: Record<string, unknown> = {}, event = 'message', key = secret) => {
      const payload = {
        chat_id: chat,
        id: 'ONE',
        timestamp: new Date().toISOString(),
        from: sender,
        is_from_me: false,
        body: 'hello ✓',
        mentions: [self],
        ...fields,
      };
      const body = JSON.stringify(
        { event, device_id: self, session_id: deviceId, payload },
        null,
        2,
      );
      const signature = createHmac('sha256', key).update(body).digest('hex');
      const response = await fetch(url, {
        method: 'POST',
        body,
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': 'sha256=' + signature,
        },
      });
      await response.arrayBuffer();
      return response;
    };
  }
  async function next() {
    await t.waitFor(() => assert.ok(events.length > 0), { timeout: 3000 });
    return events.shift()!;
  }
  return {
    adapter,
    start,
    stop,
    next,
    posts,
    checks,
    events,
    calls,
    sent,
    reactions,
    hangReactions: () => (reacting = false),
    client: adapterClient(adapter),
  };
}

test('rejects a wrong signature and ignores signed DMs before delivering the group message', async (t) => {
  const { start, next, posts } = await setup(t);
  const post = await start('live');
  const forged = await post({ id: 'FORGED' }, 'message', 'wrong');
  assert.equal(forged.status, 401);
  assert.ok((await post({ id: 'DM', chat_id: sender })).ok);
  assert.ok((await post()).ok);
  const event = await next();
  assert.equal(event.messageId, 'ONE');
  assert.deepEqual(posts, [postFromEvent(event)]);
});

test('intake makes no outbound calls and survives reopening live as history without a reply handle', async (t) => {
  const { adapter, client, start, stop, next, events, posts, checks, calls } = await setup(t);
  const post = await start('intake');
  assert.ok((await post()).ok);
  assert.deepEqual(await callLocal(adapter, '/v1/health', null), {
    ready: false,
    mode: 'intake',
    pending: 1,
  });
  await assert.rejects(client.reply('b'.repeat(64), 'no', trace), { status: 503 });
  await stop();
  assert.deepEqual(
    { events, posts, checks, calls },
    { events: [], posts: [], checks: [], calls: [] },
  );
  await start('live');
  const event = await next();
  assert.equal(event.messageId, 'ONE');
  assert.equal(event.kind, 'message');
  assert.equal(event.text, 'hello ✓');
  assert.equal(event.origin, 'history');
  assert.equal(event.replyHandle, undefined);
  assert.deepEqual(posts, [postFromEvent(event)]);
});

test('a live tag authorizes exactly one checked group reply quoting the original', async (t) => {
  const { start, next, client, calls, checks, sent } = await setup(t);
  const post = await start('live');
  assert.ok((await post()).ok);
  const { origin, replyHandle } = await next();
  assert.equal(origin, 'live');
  assert.ok(replyHandle);
  await client.prepareReply!(replyHandle);
  await client.reply(replyHandle, 'answer @123', trace);
  assert.deepEqual(checks, [{ text: 'answer ＠123', trace }]);
  await assert.rejects(client.reply(replyHandle, 'again', trace), { status: 410 });
  assert.ok(calls.includes('GET /app/status'));
  assert.deepEqual(sent, [{ phone: groupId, message: 'answer ＠123', reply_message_id: 'ONE' }]);
});

test('a signed admin revoke invalidates an unused reply handle', async (t) => {
  const { start, next, client, sent } = await setup(t);
  const post = await start('live');
  assert.ok((await post()).ok);
  const { replyHandle } = await next();
  assert.ok(replyHandle);
  assert.ok(
    (
      await post(
        { id: 'REVOKE', from: '88@s.whatsapp.net', revoked_message_id: 'ONE' },
        'message.revoked',
      )
    ).ok,
  );
  const revoked = await next();
  assert.equal(revoked.kind, 'delete');
  assert.equal(revoked.messageId, 'ONE');
  await assert.rejects(client.reply(replyHandle, 'late', trace), { status: 410 });
  assert.deepEqual(sent, []);
});

test('intake delivers only the final revision of edited or revoked messages', async (t) => {
  const { start, stop, next, posts } = await setup(t);
  const post = await start('intake');
  assert.ok((await post()).ok);
  assert.ok((await post({ id: 'TWO' })).ok);
  assert.ok(
    (await post({ id: 'EDIT', original_message_id: 'ONE', body: 'new' }, 'message.edited')).ok,
  );
  assert.ok((await post({ id: 'REVOKE', revoked_message_id: 'TWO' }, 'message.revoked')).ok);
  await stop();
  await start('live');
  const edit = await next();
  const deletion = await next();
  assert.equal(edit.kind, 'edit');
  assert.equal(edit.text, 'new');
  assert.equal(deletion.kind, 'delete');
  assert.equal(deletion.text, '');
  assert.deepEqual(posts, [postFromEvent(edit), postFromEvent(deletion)]);
});

test('a sent reply is recorded once and only a live quote of it authorizes another reply', async (t) => {
  const { start, next, client, events, sent } = await setup(t);
  const post = await start('live');
  assert.ok((await post()).ok);
  const tag = await next();
  await client.reply(tag.replyHandle!, 'answer @123', trace);
  const { eventId, timestamp, ...own } = await next();
  assert.ok(Math.abs(Date.now() - timestamp) < 5000);
  assert.deepEqual(own, {
    groupId,
    messageId: 'sent',
    senderId: self,
    kind: 'message',
    origin: 'live',
    fromMe: true,
    forwarded: false,
    text: 'answer ＠123',
    mentions: [],
    mentionsSelf: false,
    quotedId: 'ONE',
    attachments: [],
  });
  // If GOWA reported its own send as well, the core would not see it twice.
  const echo = { id: 'sent', from: self, is_from_me: true, body: 'answer ＠123', mentions: [] };
  assert.ok((await post(echo)).ok);
  const untagged = { mentions: [], body: 'why?', quoted_body: 'SECRET' };
  for (const fields of [
    { id: 'OTHER', replied_to_id: 'ONE' },
    { id: 'FORWARDED', replied_to_id: 'sent', forwarded: true },
    { id: 'MINE', replied_to_id: 'sent', is_from_me: true },
    { id: 'UNKNOWN', replied_to_id: 'sent', is_from_me: undefined },
  ]) {
    assert.ok((await post({ ...untagged, ...fields })).ok);
    const event = await next();
    assert.equal(event.messageId, fields.id);
    assert.equal(event.replyHandle, undefined);
  }
  assert.ok((await post({ ...untagged, id: 'QUOTE', replied_to_id: 'sent' })).ok);
  const quote = await next();
  assert.ok(!JSON.stringify(quote).includes('SECRET'));
  assert.deepEqual([quote.messageId, quote.quotesSelf, quote.mentionsSelf], ['QUOTE', true, false]);
  await client.reply(quote.replyHandle!, 'because', trace);
  await assert.rejects(client.reply(quote.replyHandle!, 'again', trace), { status: 410 });
  assert.deepEqual(sent[1], { phone: groupId, message: 'because', reply_message_id: 'QUOTE' });
  assert.deepEqual(events, []);
});

test('a planned message needs the setting and live mode, is checked, sent once and recorded', async (t) => {
  const { start, stop, next, client, checks, sent } = await setup(t);
  const other = 'c'.repeat(32);
  // Without the setting the route does not exist.
  await start('live');
  await assert.rejects(client.post!('Standup', trace), { status: 403 });
  await stop();
  await start('intake', true);
  await assert.rejects(client.post!('Standup', trace), { status: 503 });
  await stop();

  const post = await start('live', true);
  assert.ok((await post()).ok);
  assert.equal((await next()).messageId, 'ONE');
  await client.post!('Standup for @123', trace, 'ONE');
  await assert.rejects(client.post!('Standup for @123', trace, 'ONE'), { status: 410 });
  await client.post!('Nothing to quote', other, 'GONE');
  assert.deepEqual(checks, [
    { text: 'Standup for ＠123', trace },
    { text: 'Standup for ＠123', trace },
    { text: 'Nothing to quote', trace: other },
  ]);
  assert.deepEqual(sent, [
    { phone: groupId, message: 'Standup for ＠123', reply_message_id: 'ONE' },
    { phone: groupId, message: 'Nothing to quote' },
  ]);
  const own = await next();
  assert.partialDeepStrictEqual(own, { fromMe: true, text: 'Standup for ＠123', quotedId: 'ONE' });
});

test('👀 marks a live tag until its reply, an untagged reply when the core asks, and nothing in intake', async (t) => {
  const { start, stop, next, client, reactions } = await setup(t);
  const on = { phone: groupId, emoji: '👀' };
  const off = { phone: groupId, emoji: '' };
  await (
    await start('intake')
  )({ id: 'OLD' });
  await client.react!('a'.repeat(43), true);
  await stop();
  const post = await start('live');
  assert.equal((await next()).origin, 'history');
  await post();
  const tag = await next();
  await t.waitFor(() => assert.deepEqual(reactions, [['ONE', on]]));
  await client.reply(tag.replyHandle!, 'Monday', trace);
  await t.waitFor(() => assert.deepEqual(reactions.slice(1), [['ONE', off]]));
  reactions.length = 0;
  assert.equal((await next()).fromMe, true);

  await post({ id: 'QUOTE', replied_to_id: 'sent', mentions: [], body: 'why?' });
  const quote = await next();
  await client.react!(quote.replyHandle!, true);
  await t.waitFor(() => assert.deepEqual(reactions, [['QUOTE', on]]));
  await client.react!(quote.replyHandle!, false);
  await t.waitFor(() =>
    assert.deepEqual(reactions, [
      ['QUOTE', on],
      ['QUOTE', off],
    ]),
  );
});

test('a reaction that GOWA never answers holds up neither the queue nor the reply', async (t) => {
  const { start, next, client, reactions, hangReactions, sent } = await setup(t);
  hangReactions();
  const post = await start('live');
  await post();
  const tag = await next();
  await t.waitFor(() => assert.equal(reactions.length, 1));
  await post({ id: 'TWO', mentions: [] });
  assert.equal((await next()).messageId, 'TWO');
  const began = Date.now();
  await client.reply(tag.replyHandle!, 'Monday', trace);
  assert.ok(Date.now() - began < 3000);
  assert.equal(sent.length, 1);
  assert.equal(reactions.length, 1);
});

test('in a direct chat an untagged message is answered, without a quote while it is the latest', async (t) => {
  const { start, next, client, sent, reactions } = await setup(t, sender);
  const post = await start('live');
  const at = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();
  assert.ok((await post({ mentions: [], timestamp: at(-50) })).ok);
  const first = await next();
  assert.equal(first.groupId, sender);
  assert.ok(first.replyHandle);
  await t.waitFor(() => assert.deepEqual(reactions, [['ONE', { phone: sender, emoji: '👀' }]]));
  // A newer message that was deleted does not make the quote worth showing.
  assert.ok((await post({ id: 'TWO', mentions: [], timestamp: at(-40) })).ok);
  assert.ok((await next()).replyHandle);
  assert.ok((await post({ id: 'R', revoked_message_id: 'TWO' }, 'message.revoked')).ok);
  assert.equal((await next()).kind, 'delete');
  await client.reply(first.replyHandle, 'Hi!', trace);
  assert.deepEqual(sent, [{ phone: sender, message: 'Hi!' }]);
});

test('in a direct chat the newest message is the one sent last, not the one that arrived last', async (t) => {
  const { start, next, client, sent } = await setup(t, sender);
  const post = await start('live');
  const at = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();
  // GOWA downloads a voice note first, so the text sent after it can arrive before it.
  assert.ok((await post({ id: 'TEXT', mentions: [], timestamp: at(-20) })).ok);
  assert.ok((await post({ id: 'VOICE', mentions: [], timestamp: at(-30) })).ok);
  await next();
  const voice = await next();
  assert.equal(voice.messageId, 'VOICE');
  await client.reply(voice.replyHandle!, 'About the voice note', trace);
  assert.deepEqual(sent, [
    { phone: sender, message: 'About the voice note', reply_message_id: 'VOICE' },
  ]);
});

test('in a direct chat a revoke counts only from the author of the message', async (t) => {
  const { start, next, client, sent } = await setup(t, sender);
  const post = await start('live');
  assert.ok((await post({ mentions: [] })).ok);
  const { replyHandle } = await next();
  const revoke = { id: 'REVOKE', revoked_message_id: 'ONE' };
  assert.ok((await post({ ...revoke, from: self, is_from_me: true }, 'message.revoked')).ok);
  await client.reply(replyHandle!, 'still here', trace);
  assert.equal(sent.length, 1);
  assert.equal((await next()).text, 'still here');
  assert.ok((await post(revoke, 'message.revoked')).ok);
  assert.equal((await next()).kind, 'delete');
});

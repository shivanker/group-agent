import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import test, { type TestContext } from 'node:test';
import { adapterClient } from '../../../src/runtime/adapter.ts';
import { eventSchema, type ChatEvent } from '../../../src/shared/event.ts';
import { callLocal, listenLocal, rpcServer, type Endpoint } from '../../../src/shared/rpc.ts';
import { startGowa } from '../src/runtime.ts';

// Calls and requests between agents, with a fake router on the GOWA port and a fake core.

const groupId = '123-45@g.us';
const self = '44@s.whatsapp.net';
const person = '447700900123@s.whatsapp.net';
const deviceId = 'main';
const secret = 'a'.repeat(64);
const trace = 'b'.repeat(32);
const auth = 'family:router-token';
const callId = 'c-AAAAAAAAAAAAAAAAAAAAAA';

type Flags = {
  calls?: boolean;
  agentRequests?: boolean;
  answerAgents?: boolean;
  schedules?: boolean;
};

async function setup(t: TestContext, chat = groupId) {
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const dataDir = await mkdtemp(join(tmpdir(), 'gowa-channels-'));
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
  const events: ChatEvent[] = [];
  const posts: unknown[] = [];
  const briefs: unknown[] = [];
  const asks: unknown[] = [];
  let answerAsk: (body: unknown) => unknown = () => ({ text: 'Friday, at the boathouse.' });
  const gateServer = cleanup.use(
    rpcServer({
      '/v1/post': { token: gate.token, run: (body) => posts.push(body) },
      '/v1/check-reply': { token: gate.token, run: () => {} },
    }),
  );
  const coreServer = cleanup.use(
    rpcServer({
      '/v1/events': { token: core.token, run: (body) => events.push(eventSchema.parse(body)) },
      '/v1/voice-brief': {
        token: core.token,
        run: (body) => (briefs.push(body), { direct: false, persona: ['kind'], reason: null }),
      },
      '/v1/ask': { token: core.token, run: (body) => (asks.push(body), answerAsk(body)) },
    }),
  );
  await listenLocal(gateServer, gate.socketPath);
  await listenLocal(coreServer, core.socketPath);

  // GOWA's calls and the router's own, on one port as the router serves them.
  const calls: { path: string; auth?: string; body?: unknown; version?: string }[] = [];
  const sent: unknown[] = [];
  const reactions: unknown[] = [];
  let connected = true;
  let routerAnswer: (
    path: string,
    body: unknown,
  ) => [number, unknown] | Promise<[number, unknown]> = () => [404, ''];
  const read = async (req: IncomingMessage) =>
    req.method === 'POST' ? await json(req) : undefined;
  const http = cleanup.use(
    createServer(async (req, res) => {
      const body = await read(req);
      const path = req.url ?? '';
      const basic = req.headers.authorization?.replace(/^Basic /, '');
      calls.push({
        path: `${req.method} ${path}`,
        auth: basic && Buffer.from(basic, 'base64').toString(),
        body,
        version: req.headers['a2a-version'] as string | undefined,
      });
      if (path === '/app/status') {
        const status = {
          device_id: deviceId,
          jid: self,
          is_connected: connected,
          is_logged_in: true,
        };
        res.end(JSON.stringify({ code: 'SUCCESS', results: status }));
      } else if (path === '/send/message') {
        sent.push(body);
        res.end(JSON.stringify({ code: 'SUCCESS', results: { message_id: 'sent' + sent.length } }));
      } else if (path.endsWith('/reaction')) {
        reactions.push(path);
        res.end(JSON.stringify({ code: 'SUCCESS', results: {} }));
      } else {
        const [status, reply] = await routerAnswer(`${req.method} ${path}`, body);
        res.writeHead(status).end(typeof reply === 'string' ? reply : JSON.stringify(reply));
      }
    }),
  );
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const address = http.address();
  assert.ok(address && typeof address === 'object');
  const gowaPort = address.port;

  let runtime: Awaited<ReturnType<typeof startGowa>> | undefined;
  async function stop() {
    await runtime?.close();
    runtime = undefined;
  }
  cleanup.defer(stop);
  async function start(flags: Flags = {}, mode: 'intake' | 'live' = 'live') {
    runtime = await startGowa({
      groupId: chat,
      self,
      deviceId,
      port: gowaPort,
      auth,
      webhookPort: 0,
      secret,
      maxMediaBytes: 1024,
      dataDir,
      mediaDir,
      core,
      gate,
      adapter,
      mode,
      ...flags,
    });
  }
  /** A signed POST to the adapter's webhook port, as the router sends one. */
  async function signed(path: string, value: unknown, key = secret, headers = {}) {
    const body = JSON.stringify(value);
    const response = await fetch(`http://127.0.0.1:${runtime!.port}${path}`, {
      method: 'POST',
      body,
      headers: {
        'Content-Type': 'application/json',
        'X-Hub-Signature-256': 'sha256=' + createHmac('sha256', key).update(body).digest('hex'),
        ...headers,
      },
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined };
  }
  async function next() {
    await t.waitFor(() => assert.ok(events.length > 0), { timeout: 3000 });
    return events.shift()!;
  }
  /** A member's message, as GOWA's webhook carries it through the router. */
  async function message(id: string, from = person) {
    const payload = {
      chat_id: chat,
      id,
      timestamp: new Date().toISOString(),
      from,
      is_from_me: false,
      body: 'Can you ring me?',
      mentions: [self],
    };
    const event = { event: 'message', device_id: self, session_id: deviceId, payload };
    assert.equal((await signed('/gowa/webhook', event)).status, 200);
  }
  return {
    start,
    stop,
    signed,
    port: () => runtime!.port,
    next,
    message,
    events,
    posts,
    briefs,
    asks,
    calls,
    /** The calls that only the router serves. */
    routed: () => calls.filter((call) => /^\w+ \/(agent|a2a)\//.test(call.path)),
    sent,
    reactions,
    adapter,
    client: adapterClient(adapter),
    setConnected: (value: boolean) => (connected = value),
    setRouter: (answer: typeof routerAnswer) => (routerAnswer = answer),
    setAsk: (answer: typeof answerAsk) => (answerAsk = answer),
  };
}

const turns = (...lines: [string, 'caller' | 'agent', string][]) => ({
  op: 'turns',
  callId,
  sender: person,
  turns: lines.map(([id, speaker, text], i) => ({ id, speaker, text, at: Date.now() - 1000 + i })),
});
const ask = (id: string, deadlineMs = 20_000) => ({
  op: 'ask',
  callId,
  sender: person,
  id,
  text: 'What did we decide about Friday?',
  deadlineMs,
});

test('with the three settings off the adapter offers no new route', async (t) => {
  const { start, signed, message, next, client, adapter, routed } = await setup(t);
  await start();
  for (const path of ['/voice', '/a2a']) {
    assert.equal((await signed(path, { op: 'ended', callId })).status, 404);
    assert.equal((await signed(path, {}, 'wrong')).status, 404);
  }
  // The local socket refuses a route it does not have, as for a planned message.
  for (const path of ['/v1/call-me', '/v1/agent-peers', '/v1/agent-request', '/v1/agent-check'])
    await assert.rejects(callLocal(adapter, path, { trace }), { status: 403 });
  await assert.rejects(client.callMe!('ONE', 'Talk it through', trace), { status: 403 });
  // Messages still arrive as before, and nothing reached the router.
  await message('ONE');
  assert.equal((await next()).messageId, 'ONE');
  assert.deepEqual(routed(), []);
});

test('the router must sign /voice and /a2a as it signs webhooks', async (t) => {
  const { start, signed, port } = await setup(t);
  await start({ calls: true, answerAgents: true });
  for (const path of ['/voice', '/a2a']) {
    assert.equal((await signed(path, { op: 'ended', callId }, 'wrong')).status, 401);
    const unsigned = await fetch(`http://127.0.0.1:${port()}${path}`, {
      method: 'POST',
      body: '{}',
    });
    assert.equal(unsigned.status, 401);
  }
  assert.deepEqual(await signed('/voice', { op: 'ended', callId }), { status: 200, body: {} });
  const rpc = await signed('/a2a', {
    jsonrpc: '2.0',
    id: 7,
    method: 'GetTask',
    params: { id: 'x' },
  });
  assert.equal(rpc.status, 200);
  assert.equal(rpc.body.error.code, -32001);
  // A body that is not a call's is refused.
  assert.equal((await signed('/voice', { op: 'turns', callId: 'nope', turns: [] })).status, 400);
  // What the router adds and the adapter does not use is ignored.
  assert.equal((await signed('/voice', { op: 'ended', callId, sender: person })).status, 200);
});

test('call lines become history messages of the chat with voice- IDs, once each, and no 👀', async (t) => {
  const { start, signed, next, events, posts, reactions, message } = await setup(t);
  await start({ calls: true });
  const body = turns(['t1', 'caller', 'Hi, about Friday'], ['t2', 'agent', 'Sure, go ahead.']);
  assert.deepEqual(await signed('/voice', body), { status: 200, body: {} });
  const caller = await next();
  const agent = await next();
  assert.partialDeepStrictEqual(caller, {
    groupId,
    messageId: `voice-${callId}-t1`,
    senderId: person,
    kind: 'message',
    origin: 'history',
    fromMe: false,
    text: 'Hi, about Friday',
    mentions: [],
    mentionsSelf: false,
    voice: true,
  });
  assert.equal(caller.replyHandle, undefined);
  assert.partialDeepStrictEqual(agent, {
    messageId: `voice-${callId}-t2`,
    senderId: self,
    fromMe: true,
    voice: true,
  });
  assert.equal(posts.length, 2);
  // A repeated batch adds nothing.
  assert.equal((await signed('/voice', body)).status, 200);
  // The router's limits: ids of up to 64 characters, any time in milliseconds, and a blank line,
  // which is skipped rather than refusing the batch.
  const long = 'x'.repeat(64);
  const limits = turns([long, 'caller', 'One more thing'], ['t4', 'caller', '  ']);
  limits.turns[0]!.at += 0.5;
  assert.equal((await signed('/voice', limits)).status, 200);
  assert.equal((await next()).messageId, `voice-${callId}-${long}`);
  // A GOWA message with such an ID is dropped, so it cannot take a line's place.
  await message(`voice-${callId}-t3`);
  await message('AFTER');
  assert.equal((await next()).messageId, 'AFTER');
  assert.deepEqual(events, []);
  assert.deepEqual(
    reactions.filter((path) => String(path).includes('voice-')),
    [],
  );
});

test('a question on a call is answered to the call, without WhatsApp and without a send', async (t) => {
  const { start, signed, next, client, sent, reactions, setConnected } = await setup(t);
  await start({ calls: true });
  const answer = signed('/voice', ask('q1'));
  const event = await next();
  assert.partialDeepStrictEqual(event, {
    messageId: `voice-${callId}-q1`,
    senderId: person,
    origin: 'live',
    mentions: [self],
    mentionsSelf: true,
    voice: true,
  });
  assert.ok(event.replyHandle);
  // WhatsApp is not needed to answer a call.
  setConnected(false);
  await client.prepareReply!(event.replyHandle);
  await client.reply(event.replyHandle, 'Friday at the boathouse.', trace);
  assert.deepEqual(await answer, { status: 200, body: { answer: 'Friday at the boathouse.' } });
  await assert.rejects(client.reply(event.replyHandle, 'again', trace), { status: 410 });
  // A question as long as the router lets through.
  const long = signed('/voice', { ...ask('q2'), text: 'w'.repeat(4_000) });
  const second = await next();
  assert.equal(second.text.length, 4_000);
  await client.reply(second.replyHandle!, 'Yes.', trace);
  assert.deepEqual((await long).body, { answer: 'Yes.' });
  assert.deepEqual(sent, []);
  assert.deepEqual(reactions, []);
});

test('in a group a late answer is dropped; the adapter holds a question only until its deadline', async (t) => {
  const { start, signed, next, client, sent } = await setup(t);
  await start({ calls: true });
  const began = Date.now();
  const held = signed('/voice', ask('q1', 5_000));
  const event = await next();
  assert.deepEqual(await held, { status: 200, body: { late: true } });
  assert.ok(Date.now() - began >= 4_900);
  // The same question again is not asked twice.
  assert.deepEqual(await signed('/voice', ask('q1')), { status: 200, body: { late: true } });
  await client.prepareReply!(event.replyHandle!);
  await client.reply(event.replyHandle!, 'Friday.', trace);
  assert.deepEqual(sent, []);
});

test('in a direct chat a late answer goes to the chat, and the end of a call lets go of its questions', async (t) => {
  const { start, signed, next, client, sent } = await setup(t, person);
  await start({ calls: true });
  const held = signed('/voice', ask('q1'));
  const event = await next();
  assert.deepEqual(
    await signed('/voice', { op: 'ended', callId, reason: 'hangup', talkSeconds: 41 }),
    {
      status: 200,
      body: {},
    },
  );
  assert.deepEqual(await held, { status: 200, body: { late: true } });
  await client.reply(event.replyHandle!, 'Friday.', trace);
  // It quotes nothing: the question was never a WhatsApp message.
  assert.deepEqual(sent, [{ phone: person, message: 'Friday.' }]);
  assert.partialDeepStrictEqual(await next(), { fromMe: true, text: 'Friday.' });
  // In a direct chat only that person can be on the call.
  const stranger = { ...ask('q2'), sender: '447700900999@s.whatsapp.net' };
  assert.equal((await signed('/voice', stranger)).status, 403);
});

test('a restart in mid-call lets the call go on and sends its answer as a late one', async (t) => {
  for (const chat of [person, groupId]) {
    const { start, stop, signed, next, client, sent } = await setup(t, chat);
    await start({ calls: true });
    const held = signed('/voice', ask('q1'));
    const event = await next();
    await stop();
    assert.deepEqual(await held, { status: 200, body: { late: true } });
    await start({ calls: true });
    await client.prepareReply!(event.replyHandle!);
    await client.reply(event.replyHandle!, 'Friday.', trace);
    assert.deepEqual(sent, chat === person ? [{ phone: person, message: 'Friday.' }] : []);
    // The call's later lines are still taken.
    assert.equal((await signed('/voice', turns(['t9', 'caller', 'Thanks']))).status, 200);
    if (chat === person) assert.equal((await next()).fromMe, true);
    assert.equal((await next()).messageId, `voice-${callId}-t9`);
  }
});

test('a brief is fetched from the core, and intake serves no call and sends no request', async (t) => {
  const { start, stop, signed, briefs, events, client, routed } = await setup(t);
  await start({ calls: true });
  const brief = await signed('/voice', { op: 'brief', callId, reason: 'The plan' });
  assert.deepEqual(brief, {
    status: 200,
    body: { direct: false, persona: ['kind'], reason: null },
  });
  assert.deepEqual(briefs, [{ reason: 'The plan' }]);
  await stop();
  await start({ calls: true, agentRequests: true }, 'intake');
  assert.deepEqual(await signed('/voice', ask('q1')), { status: 200, body: { late: true } });
  // Without a brief the router places no call.
  assert.equal((await signed('/voice', { op: 'brief', callId, reason: null })).status, 403);
  assert.equal(briefs.length, 1);
  await assert.rejects(client.callMe!('ONE', 'Talk it through', trace), { status: 410 });
  const request = { agent: 't3', kind: 'handoff' as const, text: 'Fix CI', trace };
  await assert.rejects(client.agentRequest!(request), { status: 410 });
  await assert.rejects(client.agentCheck!('t3', 'x', trace), { status: 410 });
  assert.deepEqual(routed(), []);
  assert.deepEqual(events, []);
});

test('the outcome of something asked on a call goes to a direct chat unquoted, never to a group', async (t) => {
  for (const chat of [groupId, person]) {
    const { start, signed, next, client, sent } = await setup(t, chat);
    await start({ calls: true, schedules: true });
    const held = signed('/voice', ask('q1'));
    const { messageId } = await next();
    await signed('/voice', { op: 'ended', callId });
    assert.deepEqual((await held).body, { late: true });
    await client.post!('The owner approved it.', trace, messageId);
    // Posted once only, as any outcome.
    await assert.rejects(client.post!('The owner approved it.', trace, messageId), {
      status: 410,
    });
    assert.deepEqual(
      sent,
      chat === person ? [{ phone: person, message: 'The owner approved it.' }] : [],
    );
  }
});

test("call_me asks the router only for another member's message that the chat has", async (t) => {
  const { start, next, message, client, routed, setRouter, signed, briefs } = await setup(t);
  // The router fetches the brief from the adapter before it answers the adapter's own call.
  setRouter(async (path) => {
    if (path !== 'POST /agent/call') return [404, ''];
    const brief = await signed('/voice', { op: 'brief', callId, reason: 'Talk it through' });
    return brief.status === 200 ? [200, { status: 'ringing', callId }] : [502, ''];
  });
  await start({ calls: true });
  const refused = { status: 'refused', why: 'sender_unknown' };
  assert.deepEqual(await client.callMe!('NEVER', 'Talk it through', trace), refused);
  await message('ONE');
  const tag = await next();
  assert.deepEqual(await client.callMe!('ONE', 'Talk it through', trace), { status: 'ringing' });
  assert.deepEqual(briefs, [{ reason: 'Talk it through' }]);
  assert.deepEqual(routed(), [
    {
      path: 'POST /agent/call',
      auth,
      body: { message_id: 'ONE', chat: groupId, reason: 'Talk it through' },
      version: undefined,
    },
  ]);
  // The agent's own message, and one it wrote from the phone, are not someone asking.
  await client.reply(tag.replyHandle!, 'Sure', trace);
  assert.equal((await next()).fromMe, true);
  assert.deepEqual(await client.callMe!('sent1', 'Talk it through', trace), refused);
  await message('MINE', self);
  await next();
  assert.deepEqual(await client.callMe!('MINE', 'Talk it through', trace), refused);
  // The router's refusal is passed on, and a router that fails means no call.
  setRouter(() => [200, { status: 'refused', why: 'quiet_hours' }]);
  assert.deepEqual(await client.callMe!('ONE', 'Talk it through', trace), {
    status: 'refused',
    why: 'quiet_hours',
  });
  // The router refuses with 403 when it, the agent or the chat is off, and 502 without a brief.
  for (const answer of [403, 502, 500].map((status): [number, unknown] => [status, ''])) {
    setRouter(() => answer);
    assert.deepEqual(await client.callMe!('ONE', 'Talk it through', trace), {
      status: 'refused',
      why: 'voice_down',
    });
  }
  setRouter(() => [200, { status: 'maybe' }]);
  assert.equal((await client.callMe!('ONE', 'Talk it through', trace)).why, 'voice_down');
  await assert.rejects(client.callMe!('ONE', '', trace), { status: 400 });
});

test('requests to other agents go to the router as A2A, and the peers are kept for a minute', async (t) => {
  const { start, client, calls, setRouter } = await setup(t);
  const peers = [{ name: 'good-company', allow: ['ask'], about: 'The group.' }];
  const done = {
    id: 'good-company.abc.mac',
    status: { state: 'TASK_STATE_COMPLETED' },
    artifacts: [{ artifactId: 'a', parts: [{ text: 'Friday.' }] }],
  };
  setRouter((path, body) => {
    if (path === 'GET /agent/peers') return [200, peers];
    const { method } = body as { method: string };
    if (method === 'SendMessage') return [200, { jsonrpc: '2.0', id: 1, result: { task: done } }];
    return [200, { jsonrpc: '2.0', id: 1, error: { code: -32001, message: 'Task not found' } }];
  });
  await start({ agentRequests: true });
  assert.deepEqual(await client.agentPeers!(trace), peers);
  assert.deepEqual(await client.agentPeers!(trace), peers);
  const request = { agent: 'good-company', kind: 'ask' as const, text: 'Friday?', trace };
  assert.deepEqual(await client.agentRequest!(request), {
    id: 'good-company.abc.mac',
    status: 'succeeded',
    text: 'Friday.',
  });
  assert.deepEqual(await client.agentCheck!('good-company', 'good-company.old.mac', trace), {
    id: 'good-company.old.mac',
    status: 'unknown',
    text: 'Task not found',
  });
  assert.equal(calls.filter((c) => c.path === 'GET /agent/peers').length, 1);
  const [send, get] = calls.filter((c) => c.path === 'POST /a2a/good-company');
  assert.equal(send!.auth, auth);
  assert.equal(send!.version, '1.0');
  const { params } = send!.body as { params: { message: { messageId: string } } };
  assert.match(params.message.messageId, /^[0-9a-f-]{36}$/);
  assert.partialDeepStrictEqual(send!.body, {
    jsonrpc: '2.0',
    method: 'SendMessage',
    params: {
      message: {
        role: 'ROLE_USER',
        parts: [{ text: 'Friday?' }],
        metadata: { kind: 'ask', fresh: false },
      },
      configuration: { returnImmediately: true },
    },
  });
  assert.partialDeepStrictEqual(get!.body, {
    method: 'GetTask',
    params: { id: 'good-company.old.mac' },
  });
  // A grant refusal is passed on, a router that is down is not an answer.
  setRouter(() => [403, 'No grant from family to t3.']);
  assert.deepEqual(await client.agentRequest!({ ...request, agent: 't3' }), {
    status: 'refused',
    text: 'No grant from family to t3.',
  });
  setRouter(() => [502, '']);
  await assert.rejects(client.agentCheck!('t3', 'x', trace), { status: 503 });
  await assert.rejects(client.agentRequest!({ ...request, text: '' }), { status: 400 });
});

test("another agent's question is answered by the core, once, and a hand-off is refused", async (t) => {
  const { start, stop, signed, asks, setAsk } = await setup(t);
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  setAsk(async () => (await gate, { text: 'They chose the boathouse.' }));
  await start({ answerAgents: true });
  const send = (messageId: string, kind = 'ask') =>
    signed(
      '/a2a',
      {
        jsonrpc: '2.0',
        id: 'r1',
        method: 'SendMessage',
        params: {
          message: {
            messageId,
            role: 'ROLE_USER',
            parts: [{ text: 'Where is Friday?' }],
            metadata: { kind, fresh: false, from: 'family' },
          },
          configuration: { returnImmediately: true },
        },
      },
      secret,
      { 'A2A-Version': '1.0' },
    );
  const first = await send('m-1');
  assert.equal(first.status, 200);
  const { task } = first.body.result;
  assert.match(task.id, /^[A-Za-z0-9_-]{22}$/);
  assert.deepEqual(task.status, { state: 'TASK_STATE_WORKING' });
  // A repeated message is the same task.
  assert.equal((await send('m-1')).body.result.task.id, task.id);
  const get = () =>
    signed('/a2a', { jsonrpc: '2.0', id: 2, method: 'GetTask', params: { id: task.id } });
  assert.deepEqual((await get()).body.result.status, { state: 'TASK_STATE_WORKING' });
  release();
  await t.waitFor(async () =>
    assert.deepEqual((await get()).body, {
      jsonrpc: '2.0',
      id: 2,
      result: {
        id: task.id,
        status: { state: 'TASK_STATE_COMPLETED' },
        artifacts: [{ artifactId: 'answer', parts: [{ text: 'They chose the boathouse.' }] }],
      },
    }),
  );
  assert.equal(asks.length, 1);
  assert.partialDeepStrictEqual(asks[0], { from: 'family', question: 'Where is Friday?' });
  assert.match((asks[0] as { trace: string }).trace, /^[0-9a-f]{32}$/);
  const handoff = await send('m-2', 'handoff');
  assert.equal(handoff.body.error.code, -32004);
  const old = await signed('/a2a', { jsonrpc: '2.0', id: 3, method: 'Other', params: {} }, secret, {
    'A2A-Version': '0.3',
  });
  assert.equal(old.body.error.code, -32009);
  // Tasks are kept in memory only.
  await stop();
  await start({ answerAgents: true });
  assert.equal((await get()).body.error.code, -32001);
  setAsk(() => {
    throw new Error('no model');
  });
  const failed = (await send('m-3')).body.result.task;
  await t.waitFor(async () => {
    const { result } = (
      await signed('/a2a', { jsonrpc: '2.0', id: 4, method: 'GetTask', params: { id: failed.id } })
    ).body;
    assert.equal(result.status.state, 'TASK_STATE_FAILED');
  });
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { AdapterUnavailable } from '../../../src/shared/adapter.ts';
import { agents, answerOf, type routerClient } from '../src/router.ts';

type Router = ReturnType<typeof routerClient>;
const rpc = (result: unknown) => ({ status: 200, body: { jsonrpc: '2.0', id: 1, result } });
const task = (state: string, extra = {}) => ({ id: 't3.abc.mac', status: { state }, ...extra });

test('A2A states and errors map onto the states the core keeps for API requests', () => {
  const table: [string, string][] = [
    ['TASK_STATE_SUBMITTED', 'running'],
    ['TASK_STATE_WORKING', 'running'],
    ['TASK_STATE_COMPLETED', 'succeeded'],
    ['TASK_STATE_INPUT_REQUIRED', 'needs_owner'],
    ['TASK_STATE_FAILED', 'failed'],
    ['TASK_STATE_CANCELED', 'cancelled'],
    ['TASK_STATE_REJECTED', 'refused'],
  ];
  for (const [state, status] of table) {
    // SendMessage answers {task}, GetTask the task itself.
    assert.deepEqual(answerOf(rpc({ task: task(state) }), 't3'), {
      id: 't3.abc.mac',
      status,
      text: '',
    });
    assert.equal(answerOf(rpc(task(state)), 't3', 't3.abc.mac').status, status);
  }
  // The first artifact's text, or the status message when there is none.
  const message = { role: 'ROLE_AGENT', parts: [{ text: 'waiting for the owner in T3 Code' }] };
  const artifacts = [
    { artifactId: 'a', parts: [{ text: 'Fixed' }, { text: 'on a branch.' }] },
    { artifactId: 'b', parts: [{ text: 'not this' }] },
  ];
  assert.equal(
    answerOf(
      rpc(
        task('TASK_STATE_COMPLETED', {
          status: { state: 'TASK_STATE_COMPLETED', message },
          artifacts,
        }),
      ),
      't3',
    ).text,
    'Fixed\non a branch.',
  );
  assert.deepEqual(
    answerOf(
      rpc(
        task('TASK_STATE_INPUT_REQUIRED', {
          status: { state: 'TASK_STATE_INPUT_REQUIRED', message },
        }),
      ),
      't3',
    ),
    { id: 't3.abc.mac', status: 'needs_owner', text: 'waiting for the owner in T3 Code' },
  );
  const error = (code: number, message: string) => ({
    status: 200,
    body: { jsonrpc: '2.0', id: 1, error: { code, message } },
  });
  assert.deepEqual(answerOf(error(-32001, 'Task not found'), 't3', 'x'), {
    id: 'x',
    status: 'unknown',
    text: 'Task not found',
  });
  for (const code of [-32004, -32009, -32600, -32602])
    assert.equal(answerOf(error(code, 'No'), 't3').status, 'refused');
  assert.deepEqual(answerOf({ status: 403, body: 'No grant from family to t3.' }, 't3'), {
    status: 'refused',
    text: 'No grant from family to t3.',
  });
  assert.deepEqual(answerOf({ status: 429, body: '' }, 't3', 'x'), {
    id: 'x',
    status: 'refused',
    text: 'Too many requests to t3 this hour.',
  });
  // A target that is down, or an answer that is not A2A, says nothing about the task.
  for (const reply of [
    { status: 502, body: '' },
    { status: 401, body: '' },
    rpc({ task: { id: 'x' } }),
    { status: 200, body: 'ok' },
  ])
    assert.throws(() => answerOf(reply, 't3'), AdapterUnavailable);
});

test('a request holds while the other agent works, polling, and no longer than the hold', async () => {
  const sent: string[] = [];
  let states: string[] = [];
  const router = {
    async a2a(_to: string, method: string) {
      sent.push(method);
      const state = method === 'SendMessage' ? 'TASK_STATE_WORKING' : states.shift();
      if (!state) throw new Error('down');
      return rpc(method === 'SendMessage' ? { task: task(state) } : task(state));
    },
  } as unknown as Router;
  const timing = { pollMs: 20, holdMs: 200, cacheMs: 0, sendMs: 1_000, checkMs: 1_000 };
  const request = { agent: 't3', kind: 'handoff' as const, text: 'Fix CI' };

  states = ['TASK_STATE_WORKING', 'TASK_STATE_COMPLETED'];
  assert.deepEqual(await agents(router, timing).request(request), {
    id: 't3.abc.mac',
    status: 'succeeded',
    text: '',
  });
  assert.deepEqual(sent, ['SendMessage', 'GetTask', 'GetTask']);

  // Still working when the hold ends: the core checks again later. A failed look changes nothing.
  sent.length = 0;
  states = Array(100).fill('TASK_STATE_WORKING');
  states[2] = '';
  const began = Date.now();
  const answer = await agents(router, timing).request(request);
  assert.deepEqual(answer, { id: 't3.abc.mac', status: 'running', text: '' });
  assert.ok(Date.now() - began < 400);
  assert.ok(sent.length >= 5 && sent.length <= 11, String(sent.length));

  // Stopping the adapter ends a hold at the next look.
  const held = agents(router, { ...timing, holdMs: 60_000 });
  const stopped = held.request(request);
  held.stop();
  assert.equal((await stopped).status, 'running');
});

test('SendMessage waits as long as the router does, and no look outlasts the hold', async () => {
  const looks: [string, number][] = [];
  // A target that never answers a look: each one runs until its timeout.
  let first = 'TASK_STATE_COMPLETED';
  const router = {
    async a2a(_to: string, method: string, _params: unknown, timeoutMs: number) {
      looks.push([method, timeoutMs]);
      if (method === 'SendMessage') return rpc({ task: task(first) });
      await new Promise((resolve) => setTimeout(resolve, timeoutMs));
      throw new Error('timeout');
    },
  } as unknown as Router;
  const request = { agent: 't3', kind: 'handoff' as const, text: 'Fix CI' };
  // By default the router's 60 s for a target fit in SendMessage's own timeout.
  assert.equal((await agents(router).request(request)).status, 'succeeded');
  assert.deepEqual(looks, [['SendMessage', 65_000]]);

  looks.length = 0;
  first = 'TASK_STATE_WORKING';
  const timing = { pollMs: 20, holdMs: 300, cacheMs: 0, sendMs: 1_000, checkMs: 250 };
  const began = Date.now();
  assert.equal((await agents(router, timing).request(request)).status, 'running');
  const spent = Date.now() - began;
  assert.ok(spent < 400, String(spent));
  const checks = looks.filter(([method]) => method === 'GetTask').map(([, ms]) => ms);
  assert.ok(checks.length >= 1);
  assert.ok(checks[0]! <= 280 && checks.every((ms) => ms > 0 && ms <= 250), String(checks));
});

test('the peers are kept for a while, and a router that cannot list them is unavailable', async () => {
  let asked = 0;
  let up = true;
  const peers = [{ name: 't3', allow: ['handoff' as const], about: 'T3 Code' }];
  const router = {
    async peers() {
      asked++;
      if (!up) throw new Error('down');
      return peers;
    },
  } as unknown as Router;
  const cached = agents(router, {
    pollMs: 10,
    holdMs: 10,
    cacheMs: 50,
    sendMs: 10,
    checkMs: 10,
  });
  assert.deepEqual(await cached.peers(), peers);
  assert.deepEqual(await cached.peers(), peers);
  assert.equal(asked, 1);
  await new Promise((resolve) => setTimeout(resolve, 60));
  up = false;
  await assert.rejects(cached.peers(), AdapterUnavailable);
  up = true;
  assert.deepEqual(await cached.peers(), peers);
  assert.equal(asked, 3);
});

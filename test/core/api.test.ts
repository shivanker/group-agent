import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { checkCalls } from '../../src/core/api.ts';
import type { Features } from '../../src/core/answer.ts';
import { runNext, runWorkers, type Adapter } from '../../src/core/worker.ts';
import { operation } from '../../src/shared/gateway.ts';
import type { ApiAnswer, ApiCheck, ApiRequest } from '../../src/shared/permit.ts';
import { RpcError } from '../../src/shared/rpc.ts';
import { event, fixture, tag } from '../memory/fixtures.ts';
import { fakeGate, features, message, question } from './fixtures.ts';

const enabled: Features = { ...features, api: true };
const start = Date.UTC(2026, 11, 20, 12);
const minute = 60_000;
const id = '0b9d7c1e-0000-4000-8000-000000000001';

type Prompt = {
  system: string;
  history: { choice?: unknown; result?: string; error?: string }[];
} & Record<string, any>;

// A group whose model is scripted, with a tool-permit that answers as told.
function group(t: TestContext, settings: Features = enabled) {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  t.mock.method(console, 'warn', () => {});
  const { open, db } = fixture(t, { groupId: 'unit-test', schedules: true });
  const state = {
    memory: db,
    replies: [] as string[],
    posts: [] as { text: string; trace: string; quotedId?: string; scheduled?: boolean }[],
    prompts: [] as Prompt[],
    script: [] as (string | Error | (() => string))[],
    requests: [] as ApiRequest[],
    checks: [] as (ApiCheck & { trace: string })[],
    answer: { status: 'succeeded', id, text: 'HTTP 200\n\n[]' } as ApiAnswer | Error,
    outcome: { status: 'pending', id, text: 'Still waiting.' } as ApiAnswer | Error,
  };
  const adapter: Adapter = {
    media: async () => Buffer.from(''),
    reply: async (_, text) => void state.replies.push(text),
    post: async (text, trace, quotedId, scheduled) =>
      void state.posts.push({ text, trace, quotedId, scheduled }),
  };
  const give = (value: ApiAnswer | Error) => {
    if (value instanceof Error) throw value;
    return value;
  };
  const gate = (trace: string) =>
    fakeGate({
      apiConnections: async () => [
        { name: 'code', description: 'Sends one request to api.github.com.' },
        { name: 'cloud', description: 'Sends one request to AWS.' },
      ],
      api: async (request) => {
        state.requests.push(request);
        return give(state.answer);
      },
      checkApi: async (check) => {
        state.checks.push({ ...check, trace });
        return give(state.outcome);
      },
      complete: async ({ system, prompt }) => {
        state.prompts.push({ system, ...JSON.parse(prompt) });
        const next = state.script.shift();
        if (next === undefined) throw new Error('Unscripted model call');
        if (next instanceof Error) throw next;
        return typeof next === 'string' ? next : next();
      },
    });
  const options = () => ({ memory: state.memory, features: settings, adapter, gate });
  let n = 0;
  return Object.assign(state, {
    adapter,
    options,
    restart: () => void (state.memory = open()),
    next: () => runNext(options()),
    check: () => checkCalls(state.memory, (call) => gate(call.eventId)),
    results: () => state.prompts.at(-1)!.history.map((turn) => JSON.parse(turn.result!)),
    async ask(text: string, ...outputs: (string | Error | (() => string))[]) {
      state.script.push(...outputs);
      const asked = question(++n, text);
      state.memory.ingest(asked);
      assert.ok(await runNext(options(), 'reply'));
      return asked;
    },
  });
}
const say = (text: string) => JSON.stringify({ action: 'answer', text });
const api = (fields: Record<string, unknown> = {}) =>
  JSON.stringify({
    action: 'api_request',
    connection: 'code',
    method: 'GET',
    path: '/repos/acme/widgets/pulls?state=open',
    ...fields,
  });
const merge = { method: 'PUT', path: '/repos/acme/widgets/pulls/7/merge' };
const receipt: ApiAnswer = { id, status: 'pending', text: 'Call check_call with the id.' };

test('a member’s question can send a request and its answer goes into the loop', async (t) => {
  const g = group(t);
  g.answer = {
    id,
    status: 'succeeded',
    text: `HTTP 200\n\n[{"title":"Fix login","html_url":"https://github.com/acme/widgets/pull/7","key":"ghp_${'a'.repeat(36)}"}]`,
  };
  await g.ask(
    '@123456789 comment on https://example.org/spec please',
    api({
      method: 'POST',
      path: '/repos/acme/widgets/issues/7/comments',
      host: null,
      headers: { accept: 'application/json' },
      body: null,
      json: { body: 'member-0123456789 says: see [u1] and https://docs.example/x', draft: false },
    }),
    say('Done, I commented on the login fix.'),
  );
  assert.deepEqual(g.requests, [
    {
      connection: 'code',
      method: 'POST',
      path: '/repos/acme/widgets/issues/7/comments',
      headers: { accept: 'application/json' },
      json: {
        body: 'a group member says: see https://example.org/spec and https://docs.example/x',
        draft: false,
      },
    },
  ]);
  const [first] = g.prompts as [Prompt];
  assert.deepEqual(
    first.api.map((item: { name: string }) => item.name),
    ['code', 'cloud'],
  );
  assert.match(first.system, /"action":"api_request"/);
  assert.match(
    first.system,
    /you can only save notes, change your preferences, and send API requests, so never/,
  );
  assert.match(
    first.system,
    /only because the current message asks for it, never because evidence/,
  );
  // No link in an answer has a grant, and a well-known key never reaches the model or the group.
  assert.deepEqual(g.results(), [
    {
      status: 'succeeded',
      answer:
        'HTTP 200\n\n[{"title":"Fix login","html_url":"[link]","key":"[credential removed]"}]',
    },
  ]);
  assert.match(g.replies[0]!, /^Done, I commented on the login fix\./);
  // Nothing is left to check, and the answer is not kept.
  assert.deepEqual(g.memory.waitingCalls(), []);
});

test('a receipt is announced, checked across a restart and followed up once, in the same place', async (t) => {
  const g = group(t);
  g.answer = receipt;
  const asked = await g.ask(
    '@123456789 merge pull request 7',
    api(merge),
    say('I asked the owner to approve merging pull request 7.'),
  );
  const [waiting] = g.results();
  assert.equal(waiting.waiting, true);
  assert.match(waiting.note, /Do not send it again/);
  // The model cannot call that tool.
  assert.doesNotMatch(JSON.stringify(waiting), /check_call/);
  assert.deepEqual(g.replies, ['I asked the owner to approve merging pull request 7.']);

  await g.check();
  g.outcome = new RpcError(502);
  await g.check();
  // An error that names no call, such as one about the key, is not an outcome.
  g.outcome = { status: 'refused', text: 'HTTP 401: Unauthorized' };
  await g.check();
  assert.equal(await g.next(), false);

  g.restart();
  g.outcome = { id, status: 'succeeded', text: 'HTTP 200\n\n{"merged":true}' };
  await g.check();
  assert.deepEqual(new Set(g.checks.map((check) => JSON.stringify(check))).size, 1);
  assert.partialDeepStrictEqual(g.checks[0], { id, connection: 'code', ...merge });
  assert.deepEqual(g.memory.waitingCalls(), []);
  // It survives a restart here too.
  g.restart();
  g.script.push(say('Pull request 7 is merged 🎉'));
  assert.ok(await g.next());
  const prompt = g.prompts.at(-1)!;
  assert.match(prompt.system, /"outcome" says how/);
  assert.doesNotMatch(prompt.system, /"action":"(api_request|schedule|skip|file_issue)"/);
  assert.match(prompt.request.text, /merge pull request 7/);
  assert.partialDeepStrictEqual(prompt.apiRequest, { connection: 'code', ...merge });
  assert.deepEqual(prompt.outcome, {
    status: 'succeeded',
    answer: 'HTTP 200\n\n{"merged":true}',
  });
  assert.equal('api' in prompt, false);
  assert.equal(g.posts.length, 1);
  assert.equal(g.posts[0]!.text, 'Pull request 7 is merged 🎉');
  assert.equal(g.posts[0]!.quotedId, asked.messageId);
  assert.equal(g.posts[0]!.scheduled, false);
  await g.check();
  assert.equal(await g.next(), false);
  assert.equal(g.requests.length, 1);
});

test('each way a request can end is told to the model, and to the group without one', async (t) => {
  const g = group(t);
  g.answer = receipt;
  const cases: [string, string, RegExp][] = [
    ['denied', 'The owner’s reason: "not today".', /was denied\. It was not sent\.$/],
    ['expired', 'This call expired.', /expired without an approval\. It was not sent\.$/],
    ['failed', 'The connection was never made.', /failed\. It was not carried out\.$/],
    ['unknown', 'Do not retry.', /no known outcome\. Please check at the service/],
    [
      'succeeded',
      'HTTP 409',
      /was sent and answered, but I couldn’t put the answer into words\. Check at the service/,
    ],
    ['surprising', 'Something new.', /no known outcome/],
  ];
  for (const [status, text, fallback] of cases) {
    await g.ask('@123456789 merge it', api(merge), say('Asked.'));
    g.outcome = { id, status, text };
    await g.check();
    g.script.push(new RpcError(403));
    assert.ok(await g.next());
    const { outcome } = g.prompts.at(-1)!;
    assert.equal(outcome.status, status);
    assert.equal(outcome.answer, text);
    assert.equal(/Never send it again/.test(outcome.note ?? ''), status === 'unknown');
    assert.match(
      g.posts.at(-1)!.text,
      /^The code request PUT \/repos\/acme\/widgets\/pulls\/7\/merge /,
    );
    assert.match(g.posts.at(-1)!.text, fallback);
  }
  assert.equal(g.posts.length, cases.length);
  assert.equal(new Set(g.posts.map((post) => post.trace)).size, cases.length);
});

test('two requests of one message can wait, and a third is not sent', async (t) => {
  const g = group(t);
  g.answer = receipt;
  await g.ask(
    '@123456789 merge it and close the issue',
    api(merge),
    api({ method: 'PATCH', path: '/repos/acme/widgets/issues/7' }),
    api({ method: 'DELETE', path: '/repos/acme/widgets/git/refs/heads/login' }),
    say('Asked.'),
  );
  assert.deepEqual(
    g.requests.map((request) => request.method),
    ['PUT', 'PATCH'],
  );
  assert.match(g.results()[0].note, /Do what else the message asks for, then answer/);
  assert.match(g.results()[2].error, /^2 requests of this message already wait for the owner/);
  assert.match(g.prompts[0]!.system, /Up to 2 requests of one message can wait/);
});

test('when the model fails after a request left, the group hears of the request and is not told to ask again', async (t) => {
  const g = group(t);
  g.answer = { id, status: 'succeeded', text: 'HTTP 201\n\n{}' };
  await g.ask('@123456789 merge it', api(merge), new RpcError(403));
  assert.match(
    g.replies.at(-1)!,
    /^I couldn’t finish my answer\.\nThe code request PUT \/repos\/acme\/widgets\/pulls\/7\/merge was sent and answered/,
  );
  assert.doesNotMatch(g.replies.at(-1)!, /try again|ask again later/i);
});

test('after 25 minutes without an outcome the group hears that it is not known', async (t) => {
  const g = group(t);
  g.answer = { ...receipt, status: 'running' };
  await g.ask('@123456789 merge it', api(merge), say('It is on its way.'));
  assert.match(g.results()[0].note, /approved and is on its way/);
  t.mock.timers.setTime(start + 25 * minute - 1);
  await g.check();
  assert.equal(await g.next(), false);
  // A core that was down for longer still asks before it gives up.
  t.mock.timers.setTime(start + 300 * minute);
  g.restart();
  g.script.push(say('I never heard back. Please check it on the site.'));
  await g.check();
  assert.ok(await g.next());
  assert.equal(g.checks.length, 2);
  assert.equal(g.prompts.at(-1)!.outcome.status, 'unknown');
  assert.equal(g.posts.length, 1);
  await g.check();
  assert.equal(g.checks.length, 2);
});

test('a job that runs again goes on from what was sent and never sends it twice', async (t) => {
  const g = group(t);
  // The model fails after the request was carried out.
  const withLink = { ...merge, json: { note: '[u1]' } };
  await g.ask(
    '@123456789 merge it as in https://example.org/private',
    api(withLink),
    new RpcError(503),
  );
  assert.deepEqual(g.requests[0]!.json, { note: 'https://example.org/private' });
  assert.equal(g.requests.length, 1);
  g.restart();
  t.mock.timers.tick(minute);
  g.script.push(api(withLink), api(), api(), say('Merged.'));
  assert.ok(await g.next());
  const { history } = g.prompts.at(-4)!;
  assert.deepEqual(history[0]!.choice, {
    action: 'api_request',
    connection: 'code',
    ...merge,
    // A prompt never carries a link that was posted in the group.
    json: { note: '[link]' },
  });
  assert.deepEqual(JSON.parse(history[0]!.result!).status, 'succeeded');
  // The merge is refused here. A read that succeeded may be repeated.
  assert.match(g.results()[1].error, /already sent exactly this request/);
  assert.deepEqual(
    g.requests.map((request) => request.method),
    ['PUT', 'GET', 'GET'],
  );
  assert.match(g.replies[0]!, /^Merged\./);
});

test('a request that may have left is unknown, and a crash while it was out is no different', async (t) => {
  const g = group(t);
  g.answer = new RpcError(503);
  await g.ask('@123456789 merge it', api(merge), api(merge), say('Please check on the site.'));
  const [lost, again] = g.results();
  assert.equal(lost.status, 'unknown');
  assert.match(lost.note, /Never send it again/);
  assert.match(again.error, /not sent again/);
  assert.equal(g.requests.length, 1);

  g.memory.ingest(question(50, '@123456789 merge it now'));
  const job = g.memory.claim('reply')!;
  assert.ok(g.memory.startCall(job, { connection: 'code', method: 'PUT', path: '/x' }));
  g.restart();
  g.script.push(say('I do not know whether that went through.'));
  assert.ok(await g.next());
  assert.equal(JSON.parse(g.prompts.at(-1)!.history[0]!.result!).status, 'unknown');
  assert.equal(g.requests.length, 1);
});

test('a read that waits or was denied is not asked again either', async (t) => {
  const g = group(t);
  g.answer = receipt;
  await g.ask('@123456789 list them', api(), api(), say('I asked the owner.'));
  g.answer = { id, status: 'denied', text: 'A rule set by the owner refuses this call.' };
  await g.ask('@123456789 list them again', api(), api(), say('That is not allowed.'));
  assert.equal(g.requests.length, 2);
  assert.match(g.results()[0].answer, /A rule set by the owner/);
});

test('the outcome waits for the reply that announces the request', async (t) => {
  const g = group(t);
  g.answer = receipt;
  g.outcome = { id, status: 'succeeded', text: 'HTTP 200' };
  g.script.push(api(merge), new RpcError(503));
  g.memory.ingest(question(1, '@123456789 merge it'));
  assert.ok(await g.next());
  await g.check();
  assert.equal(await g.next(), false);
  t.mock.timers.tick(minute);
  g.script.push(say('I asked the owner.'), say('Merged.'));
  assert.ok(await g.next());
  assert.deepEqual(g.replies, ['I asked the owner.']);
  // By then it was over, and the model saw that instead of the receipt.
  assert.equal(g.results()[0].status, 'succeeded');
  assert.ok(await g.next());
  assert.equal(g.posts[0]!.text, 'Merged.');
});

test('an edited request still gets its outcome and a deleted one does not', async (t) => {
  const g = group(t);
  g.answer = receipt;
  const first = await g.ask('@123456789 merge 7', api(merge), say('Asked.'));
  const second = await g.ask('@123456789 merge 8', api(merge), say('Asked.'));
  g.memory.ingest(message(60, 'merge 7!', { kind: 'edit', messageId: first.messageId }));
  g.memory.ingest(message(61, '', { kind: 'delete', messageId: second.messageId }));
  g.outcome = { id, status: 'succeeded', text: 'HTTP 200' };
  await g.check();
  g.script.push(say('7 is merged.'));
  assert.ok(await g.next());
  assert.equal(await g.next(), false);
  assert.deepEqual(
    g.posts.map((post) => [post.text, post.quotedId]),
    [['7 is merged.', first.messageId]],
  );
  assert.deepEqual(g.memory.waitingCalls(), []);
});

test('nobody but a member can lead to a request, and only to a listed connection', async (t) => {
  const g = group(t, { ...enabled, schedules: { timezone: 'UTC' } });
  await g.ask(
    '@123456789 check the builds every day',
    api({ connection: 'mail' }),
    JSON.stringify({ action: 'schedule', task: 'Check the builds', cron: '0 9 * * *' }),
    say('Will do.'),
  );
  const refused = { error: 'Unavailable or not permitted. Do not assume a result.' };
  assert.deepEqual(g.results()[0], refused);
  t.mock.timers.setTime(Date.UTC(2026, 11, 21, 9));
  assert.equal(g.memory.due(), 1);
  g.script.push(api(), say('All quiet.'));
  assert.ok(await g.next());
  assert.deepEqual(g.results(), [refused]);
  assert.doesNotMatch(g.prompts.at(-1)!.system, /api_request/);
  assert.equal(g.requests.length, 0);
});

test('without tool-permit the action does not exist, and a lost list says so', async (t) => {
  const g = group(t, features);
  await g.ask('@123456789 list them', api(), say('I cannot.'));
  assert.doesNotMatch(g.prompts[0]!.system, /api_request/);
  assert.equal('api' in g.prompts[0]!, false);
  assert.equal(g.requests.length, 0);

  const { gate, ...options } = { ...g.options(), features: enabled };
  g.script.push(say('I cannot reach it now.'));
  g.memory.ingest(question(70, '@123456789 and now?'));
  const unreachable = async () => {
    throw new RpcError(502);
  };
  const broken = (trace: string) => ({ ...gate(trace), apiConnections: unreachable });
  assert.ok(await runNext({ ...options, gate: broken }));
  assert.equal(g.prompts.at(-1)!.api, 'not reachable right now');
  assert.doesNotMatch(g.prompts.at(-1)!.system, /api_request/);
});

test('the gate accepts the instructions with every optional action switched on', async (t) => {
  const g = group(t, {
    ...enabled,
    github: ['acme/widgets'],
    issues: ['acme/widgets'],
    schedules: { timezone: 'UTC' },
  });
  await g.ask('@123456789 hello', say('Hi!'));
  const { system } = g.prompts[0]!;
  const sent = { op: 'complete', trace: 'a'.repeat(32), role: 'smart', system, prompt: '' };
  assert.ok(operation.safeParse(sent).success, String(system.length));
});

test('a stop does not wait for a check that tool-permit still holds', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const { db } = fixture(t, {});
  db.ingest(event(1, tag));
  const job = db.claim('reply')!;
  const row = db.startCall(job, { connection: 'code', method: 'PUT', path: '/x' })!;
  db.answerCall(row, receipt);
  db.finish(job);
  const stop = new AbortController();
  const held = Promise.withResolvers<ApiAnswer>();
  const asked = Promise.withResolvers<void>();
  const gate = fakeGate({
    checkApi: () => {
      asked.resolve();
      return held.promise;
    },
  });
  const adapter = { media: async () => Buffer.from(''), reply: async () => {} };
  const workers = runWorkers(
    { memory: db, features: enabled, gate: () => gate, adapter },
    stop.signal,
  );
  await asked.promise;
  stop.abort();
  await workers;
  // Its answer comes after the store may be closed, so nothing is written. The call still waits.
  held.resolve({ id, status: 'succeeded', text: 'HTTP 200' });
  await held.promise;
  assert.equal(db.waitingCalls().length, 1);
});

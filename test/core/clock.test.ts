import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { runNext, type Adapter, type WorkerOptions } from '../../src/core/worker.ts';
import type { Gateway } from '../../src/shared/gateway.ts';
import type { Completion } from '../../src/shared/models.ts';
import { RpcError } from '../../src/shared/rpc.ts';
import { fixture } from '../memory/fixtures.ts';
import { fakeGate, features, message, question } from './fixtures.ts';

const second = 1000;
type Output = string | Error | (() => string | Promise<string>);

// A group whose clock the test sets, in seconds since the start. "Date" only queues jobs.
function group(t: TestContext, gateway: Partial<Gateway> = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 30) });
  t.mock.method(console, 'warn', () => {});
  const { db, open } = fixture(t, { groupId: 'unit-test', schedules: true });
  const script: Output[] = [];
  const calls: Completion[] = [];
  const replies: string[] = [];
  const posts: string[] = [];
  const state = { memory: db, at: 0 };
  const adapter: Adapter = {
    media: async () => Buffer.from(''),
    reply: async (_, text) => void replies.push(text),
    post: async (text) => void posts.push(text),
  };
  const gate = fakeGate({
    apiConnections: async () => [{ name: 'code', description: 'Sends one request.' }],
    complete: async (request) => {
      calls.push(request);
      const next = script.shift();
      if (next === undefined) throw new Error('Unscripted model call');
      if (next instanceof Error) throw next;
      return typeof next === 'string' ? next : next();
    },
    ...gateway,
  });
  const options = (): WorkerOptions => ({
    memory: state.memory,
    features: {
      ...features,
      api: true,
      github: ['acme/widgets'],
      issues: ['acme/widgets'],
      schedules: { timezone: 'UTC' },
    },
    adapter,
    gate: () => gate,
    now: () => state.at * second,
  });
  return Object.assign(state, {
    adapter,
    script,
    calls,
    replies,
    posts,
    restart: () => void (state.memory = open()),
    run: (...outputs: Output[]) => {
      script.push(...outputs);
      return runNext(options());
    },
    wait: (seconds: number) => t.mock.timers.tick(seconds * second),
    last: () => JSON.parse(calls.at(-1)!.prompt),
    results: () =>
      JSON.parse(calls.at(-1)!.prompt).history.map((entry: any) => entry.error ?? entry.result),
  });
}
const say = (text: string) => JSON.stringify({ action: 'answer', text });
const github = '{"action":"github","repo":"acme/widgets","query":"overview"}';
const api = '{"action":"api_request","connection":"code","method":"PUT","path":"/merge"}';

test('each model call gets what is left, and after 150 seconds the next turn is the answer', async (t) => {
  let lookups = 0;
  const g = group(t, { github: async () => ({ commits: ++lookups }) });
  g.memory.ingest(question(1, '@123456789 how is the build?'));
  const then = (at: number, text: string) => () => {
    g.at = at;
    return text;
  };
  await g.run(then(40, github), then(151, github), then(170, 'not JSON'), say('Green.'));
  assert.deepEqual(
    g.calls.map(({ timeoutMs }) => timeoutMs),
    [180_000, 140_000, 29_000, 10_000],
  );
  assert.deepEqual(
    g.calls.map(({ prompt }) => JSON.parse(prompt).finalAnswerRequired),
    [false, false, true, true],
  );
  assert.equal(lookups, 1);
  assert.match(g.results()[1], /No lookups are left, so this one did not start/);
  assert.deepEqual(g.replies, ['Green.']);
});

test('retries, changed evidence and a restart share one clock, which ends with an apology', async (t) => {
  const g = group(t);
  g.memory.ingest(message(1, 'Friday', { timestamp: Date.UTC(2026, 10, 30) }));
  g.memory.ingest(question(2, '@123456789 when?', { timestamp: Date.UTC(2026, 10, 30) }));
  g.at = 1000;
  await g.run(new RpcError(502));
  g.wait(1);
  g.at += 50;
  await g.run(() => {
    g.memory.ingest(message(3, 'Monday', { kind: 'edit', messageId: 'message-1' }));
    return say('Friday.');
  });
  g.wait(1);
  g.restart();
  g.at += 50;
  await g.run(new RpcError(502));
  assert.deepEqual(
    g.calls.map(({ timeoutMs }) => timeoutMs),
    [180_000, 130_000, 80_000],
  );
  assert.deepEqual(g.replies, []);
  g.wait(60);
  g.at += 80;
  assert.ok(await g.run());
  assert.equal(g.calls.length, 3);
  assert.deepEqual(g.replies, [
    'Sorry, I ran out of time for this answer. Please ask again, or ask for less at once.',
  ]);
  assert.equal(await g.run(), false);
});

test('a retry that would come too late gives way to the apology, and so does a model that hangs', async (t) => {
  const g = group(t);
  g.memory.ingest(question(1, '@123456789 when?'));
  await g.run(() => {
    g.at = 170;
    throw new RpcError(503);
  });
  assert.match(g.replies[0]!, /^Sorry, I ran out of time/);

  g.at = 0;
  g.memory.ingest(question(2, '@123456789 and now?'));
  await g.run(
    () => {
      g.at = 178.9;
      return 'not JSON';
    },
    () => {
      setTimeout(() => (g.at = 180), 500);
      return new Promise(() => {});
    },
  );
  assert.equal(g.calls.at(-1)!.timeoutMs, 1100);
  assert.match(g.replies[1]!, /^Sorry, I ran out of time/);
});

test('a lookup that is still running after 150 seconds is abandoned, and the answer is told', async (t) => {
  const g = group(t, { github: () => new Promise(() => {}) });
  g.memory.ingest(question(1, '@123456789 how is the build?'));
  await g.run(() => {
    g.at = 149.95;
    return github;
  }, say('I could not check.'));
  assert.match(g.results()[0], /still running when the time for lookups ended/);
  assert.deepEqual(g.replies, ['I could not check.']);
});

test('a request or a change starts only with a minute left, is never abandoned and is named', async (t) => {
  const sent: string[] = [];
  const g = group(t, {
    api: async ({ path }) => {
      sent.push(path);
      // The owner takes longer than the answer has.
      g.at = 181;
      return { id: 'call', status: 'succeeded', text: 'HTTP 200' };
    },
    issue: async () => assert.fail('too late'),
  });
  const late = (at: number, text: string) => () => {
    g.at = at;
    return text;
  };
  g.memory.ingest(question(1, '@123456789 merge it and file an issue'));
  const file = '{"action":"file_issue","repo":"acme/widgets","title":"Login fails"}';
  await g.run(late(91, api), file, say('Too late for that.'));
  for (const result of g.results()) assert.match(result, /Nothing was sent/);
  assert.deepEqual(sent, []);

  g.at = 0;
  g.memory.ingest(question(2, '@123456789 merge it'));
  await g.run(late(90, api));
  assert.deepEqual(sent, ['/merge']);
  assert.match(
    g.replies.at(-1)!,
    /^Sorry, I ran out of time for this answer\.\nThe code request PUT \/merge was sent and answered/,
  );
});

test('a planned run has the same time for each attempt and then falls back to its own words', async (t) => {
  const g = group(t);
  g.memory.ingest(question(1, '@123456789 remind us'));
  const plan = '{"action":"schedule","task":"Send the invoice","after_minutes":5}';
  await g.run(plan, say('Will do.'));
  g.wait(300);
  assert.equal(g.memory.due(), 1);
  const slow = () => {
    g.at += 179.5;
    return github;
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    assert.deepEqual(g.posts, []);
    g.at += 1000;
    assert.ok(await g.run(slow));
    assert.equal(g.calls.at(-1)!.timeoutMs, 180_000);
    g.wait(300);
  }
  assert.deepEqual(g.posts, ['⏰ Send the invoice']);
});

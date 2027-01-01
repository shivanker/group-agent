import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { Features } from '../../src/core/answer.ts';
import { runNext, type Adapter } from '../../src/core/worker.ts';
import { replyUrls } from '../../src/shared/links.ts';
import { RpcError } from '../../src/shared/rpc.ts';
import { localTime, nextRun, parseCron, parseTime, validZone } from '../../src/shared/schedule.ts';
import { event, fixture, tag } from '../memory/fixtures.ts';
import { fakeGate, features, memoryFor, message, question } from './fixtures.ts';

const planning = { ...features, schedules: { timezone: 'Asia/Kolkata' } };
// Wednesday 20:10 in Kolkata.
const start = Date.UTC(2026, 11, 16, 14, 40);
const nine = (day: number) => Date.UTC(2026, 11, day, 3, 30);

type Prompt = {
  system: string;
  history: { choice?: unknown; result?: string; error?: string }[];
} & Record<string, any>;

// One group with a clock, a scripted model and an adapter that records what it sends.
function group(t: TestContext, enabled: Features = planning) {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  t.mock.method(console, 'warn', () => {});
  const memory = memoryFor(t, { schedules: !!enabled.schedules });
  const replies: string[] = [];
  const posts: { text: string; trace: string; quotedId?: string }[] = [];
  const prompts: Prompt[] = [];
  const script: (string | Error)[] = [];
  const adapter: Adapter = {
    media: async () => Buffer.from(''),
    reply: async (_, text) => void replies.push(text),
    post: async (text, trace, quotedId) => void posts.push({ text, trace, quotedId }),
  };
  const gate = fakeGate({
    complete: async ({ system, prompt }) => {
      prompts.push({ system, ...JSON.parse(prompt) });
      const next = script.shift();
      if (next === undefined) throw new Error('Unscripted model call');
      if (next instanceof Error) throw next;
      return next;
    },
  });
  const options = { memory, features: enabled, adapter, gate: () => gate };
  let id = 0;
  return {
    memory,
    adapter,
    replies,
    posts,
    prompts,
    script,
    options,
    /** Sends a tagged message and runs its reply job with the scripted model output. */
    async ask(text: string, ...outputs: (string | Error)[]) {
      script.push(...outputs);
      const event = question(++id, text);
      memory.ingest(event);
      assert.ok(await runNext(options, 'reply'));
      return event;
    },
    /** Moves the clock, queues what is due and runs it. */
    async at(time: number, ...outputs: (string | Error)[]) {
      script.push(...outputs);
      t.mock.timers.setTime(time);
      const due = memory.due();
      while (await runNext(options, 'background'));
      return due;
    },
    results: () => prompts.at(-1)!.history.map((turn) => JSON.parse(turn.result ?? 'null')),
  };
}
const say = (text: string, extra = {}) => JSON.stringify({ action: 'answer', text, ...extra });
const plan = (fields: Record<string, unknown>) =>
  JSON.stringify({ action: 'schedule', task: 'Remind Asha to send the invoice', ...fields });

test('cron and local times follow the named zone through clock changes', () => {
  const runs = (expr: string, from: string, zone: string, count: number) => {
    const found: string[] = [];
    for (let time = Date.parse(from); found.length < count;) {
      time = nextRun(parseCron(expr), time, zone)!;
      found.push(localTime(time, zone) + ' ' + new Date(time).toISOString().slice(11, 16));
    }
    return found;
  };
  assert.deepEqual(runs('0 9 * * 1-5', '2026-12-18T03:30:00Z', 'Asia/Kolkata', 2), [
    'Mon 2026-12-21 09:00 03:30',
    'Tue 2026-12-22 09:00 03:30',
  ]);
  // 02:30 does not exist on the night the clocks go forward. It occurs twice when they go back.
  assert.deepEqual(runs('30 2 * * *', '2026-03-28T12:00:00Z', 'Europe/Berlin', 2), [
    'Sun 2026-03-29 03:30 01:30',
    'Mon 2026-03-30 02:30 00:30',
  ]);
  assert.deepEqual(runs('30 2 * * *', '2026-03-07T12:00:00Z', 'America/New_York', 2), [
    'Sun 2026-03-08 03:30 07:30',
    'Mon 2026-03-09 02:30 06:30',
  ]);
  assert.deepEqual(runs('30 1 * * *', '2026-10-31T12:00:00Z', 'America/New_York', 2), [
    'Sun 2026-11-01 01:30 05:30',
    'Mon 2026-11-02 01:30 06:30',
  ]);
  // A day and a weekday together mean either. Names, lists, steps and Sunday as 7 are accepted.
  assert.deepEqual(runs('0 18 1,15 * fri', '2026-12-26T00:00:00Z', 'UTC', 3), [
    'Fri 2027-01-01 18:00 18:00',
    'Fri 2027-01-08 18:00 18:00',
    'Fri 2027-01-15 18:00 18:00',
  ]);
  assert.deepEqual(runs('15 */12 * JAN 7', '2026-12-16T00:00:00Z', 'UTC', 2), [
    'Sun 2027-01-03 00:15 00:15',
    'Sun 2027-01-03 12:15 12:15',
  ]);
  assert.equal(
    localTime(nextRun(parseCron('0 0 29 2 *'), start, 'UTC')!, 'UTC'),
    'Tue 2028-02-29 00:00',
  );
  assert.equal(nextRun(parseCron('0 0 31 2 *'), start, 'UTC'), undefined);
  for (const bad of [
    '* * * *',
    '60 * * * *',
    '0 9 * * 8',
    '0 9 * * 5-1',
    '*/0 * * * *',
    '0 9 * mon *',
    'a b c d e',
    '0 9 * * 1-5-call_me',
    '0 9 * * */2/x',
  ])
    assert.throws(() => parseCron(bad), bad);

  assert.equal(parseTime('2026-12-17T09:00', 'Asia/Kolkata'), nine(17));
  assert.equal(parseTime('2026-12-17 09:00:00', 'Asia/Kolkata'), nine(17));
  assert.equal(parseTime('2026-12-17T03:30Z', 'Asia/Kolkata'), nine(17));
  assert.equal(parseTime('2026-12-17T09:00+05:30', 'UTC'), nine(17));
  for (const bad of ['2026-02-31T09:00', 'tomorrow', '09:00', '2026-12-17'])
    assert.equal(parseTime(bad, 'UTC'), undefined, bad);
  assert.ok(validZone('Europe/Berlin') && validZone('UTC'));
  assert.ok(!validZone('Mars/Phobos') && !validZone(''));
});

test('a tagged request plans one message, which is posted once at its time and quotes the request', async (t) => {
  const g = group(t);
  const before = { timestamp: start - 3600_000 };
  g.memory.ingest(message(40, 'I still owe Meera the invoice', before));
  const asked = await g.ask(
    '@123456789 remind Asha tomorrow at 9 to send the invoice',
    plan({ at: '2026-12-17T09:00' }),
    say('Will do! Asha gets a nudge tomorrow at 9 ⏰'),
  );
  assert.deepEqual(g.replies, [
    'Will do! Asha gets a nudge tomorrow at 9 ⏰\n\n⏰ Thu 2026-12-17 09:00 Asia/Kolkata',
  ]);
  assert.ok(replyUrls(g.replies[0]!));
  const [first, second] = g.prompts as [Prompt, Prompt];
  assert.match(first.system, /"action":"schedule"/);
  assert.equal(first.now, 'Wed 2026-12-16 20:10');
  assert.equal(first.timezone, 'Asia/Kolkata');
  assert.deepEqual(JSON.parse(second.history[0]!.result!), {
    planned: true,
    first_run: 'Thu 2026-12-17 09:00',
    timezone: 'Asia/Kolkata',
    repeats: false,
  });
  assert.partialDeepStrictEqual(g.memory.schedules(), [
    {
      messageId: asked.messageId,
      task: 'Remind Asha to send the invoice',
      next: nine(17),
      runs: 0,
    },
  ]);

  assert.equal(await g.at(nine(17) - 1), 0);
  assert.equal(
    await g.at(nine(17), say('Asha, time to send that invoice! 📨', { sources: ['m1', 'm2'] })),
    1,
  );
  const run = g.prompts.at(-1)!;
  assert.doesNotMatch(run.system, /"action":"schedule"|current direct question/);
  assert.match(run.system, /"action":"skip"/);
  assert.equal(run.task, 'Remind Asha to send the invoice');
  assert.deepEqual(run.schedule, {
    id: 1,
    repeats: null,
    run: 1,
    memo: null,
  });
  assert.match(run.request.text, /remind Asha tomorrow at 9/);
  assert.equal(run.now, 'Thu 2026-12-17 09:00');
  assert.equal(g.posts.length, 1);
  // The post quotes the request, so only the other source is listed under it.
  assert.equal(
    g.posts[0]!.text,
    'Asha, time to send that invoice! 📨\n\n[m2] 2026-12-16 13:40 UTC · I still owe Meera the invoice',
  );
  assert.equal(g.posts[0]!.quotedId, asked.messageId);
  assert.match(g.posts[0]!.trace, /^[0-9a-f]{32}$/);
  // Nothing is left to run, however long the core keeps going.
  assert.deepEqual(g.memory.schedules(), []);
  assert.equal(await g.at(nine(17) + 400 * 24 * 3600_000), 0);
  assert.equal(g.posts.length, 1);
  assert.equal(g.replies.length, 1);
});

test('a repeating task can stay silent, leave itself a note and end itself', async (t) => {
  const g = group(t);
  await g.ask(
    '@123456789 every weekday at 9 tell us if the build is red',
    plan({
      task: 'Say whether the build is red, only when that changed',
      cron: '0  9 * * mon-fri',
    }),
    say('On it, weekdays at 9.'),
  );
  assert.match(
    g.replies[0]!,
    /\n\n⏰ Thu 2026-12-17 09:00 Asia\/Kolkata · repeats `0 9 \* \* mon-fri`$/,
  );
  assert.ok(replyUrls(g.replies[0]!));

  await g.at(nine(17), JSON.stringify({ action: 'skip', memo: 'green on Thursday' }));
  assert.equal(g.posts.length, 0);
  assert.partialDeepStrictEqual(g.memory.schedules(), [
    { next: nine(18), runs: 1, memo: 'green on Thursday' },
  ]);

  await g.at(
    nine(18),
    '{"action":"cancel_schedule","id":2}',
    '{"action":"cancel_schedule","id":1}',
    say('The build went red overnight 🚨', { memo: 'red on Friday' }),
  );
  const run = g.prompts.at(-1)!;
  assert.deepEqual(run.schedule, {
    id: 1,
    repeats: '0 9 * * mon-fri',
    run: 2,
    memo: 'green on Thursday',
  });
  // A run can end only its own schedule.
  assert.deepEqual(g.results(), [
    { error: 'Unavailable or not permitted. Do not assume a result.' },
    { cancelled: true },
  ]);
  assert.deepEqual(
    g.posts.map((post) => post.text),
    ['The build went red overnight 🚨'],
  );
  assert.deepEqual(g.memory.schedules(), []);
  assert.equal(await g.at(nine(21)), 0);
});

test('each run has its own trace and a run cannot plan another', async (t) => {
  const g = group(t);
  await g.ask('@123456789 post the standup link daily', plan({ cron: '0 9 * * *' }), say('Sure.'));
  await g.at(nine(17), plan({ after_minutes: 5 }), say('Standup time!'));
  await g.at(nine(18), say('Standup time again!'));
  assert.deepEqual(JSON.parse(g.prompts.at(-2)!.history[0]!.result!), {
    error: 'Unavailable or not permitted. Do not assume a result.',
  });
  assert.equal(g.memory.schedules().length, 1);
  assert.equal(g.posts.length, 2);
  assert.notEqual(g.posts[0]!.trace, g.posts[1]!.trace);
  const reply = g.memory.jobs().counts;
  assert.deepEqual(
    reply.map((row) => [row.kind, row.status, row.count]),
    [
      ['reply', 'done', 1],
      ['scheduled', 'done', 2],
    ],
  );
});

test('a run cannot file or change an issue', async (t) => {
  const g = group(t, { ...planning, github: ['acme/widgets'], issues: ['acme/widgets'] });
  const gate = g.options.gate();
  let changes = 0;
  g.options.gate = () => ({ ...gate, issue: async () => ({ filed: !!++changes }) });
  await g.ask('@123456789 check the build daily', plan({ cron: '0 9 * * *' }), say('Sure.'));
  assert.match(g.prompts[0]!.system, /file_issue/);
  await g.at(
    nine(17),
    '{"action":"file_issue","repo":"acme/widgets","title":"The build failed"}',
    say('The build failed.'),
  );
  assert.deepEqual(g.results(), [
    { error: 'Unavailable or not permitted. Do not assume a result.' },
  ]);
  assert.doesNotMatch(g.prompts.at(-1)!.system, /file_issue/);
  assert.equal('issueRepos' in g.prompts.at(-1)!, false);
  assert.equal(changes, 0);
});

test('a plan the clock cannot honour is explained to the model and nothing is stored', async (t) => {
  const g = group(t);
  await g.ask(
    '@123456789 ping us every ten minutes',
    plan({ cron: '*/10 * * * *' }),
    plan({ at: '2026-12-16T20:10' }),
    plan({ at: '2026-12-17T09:00', cron: '0 9 * * *' }),
    plan({ at: '2026-12-17T09:00', timezone: 'Mars/Phobos' }),
    say('I can do that at most once an hour.'),
  );
  assert.deepEqual(
    g.results().map((result) => result.error),
    [
      'A repeating task runs at most once an hour. Give one minute value.',
      'That time has passed. See "now".',
      'Give exactly one of "at", "after_minutes" and "cron".',
      'Unknown timezone. Use an IANA name such as Europe/Berlin.',
    ],
  );
  await g.ask(
    '@123456789 and on 31 February?',
    plan({ cron: '0 9 31 2 *' }),
    plan({ cron: 'every day' }),
    plan({ at: '2028-01-01T09:00' }),
    plan({ at: '2026-12-17T09:00', until: '2026-12-20T09:00' }),
    say('That date never comes.'),
  );
  assert.deepEqual(
    g.results().map((result) => result.error),
    [
      'That never runs.',
      'Invalid cron. Use five fields: minute hour day month weekday.',
      'Plan at most a year ahead.',
      '"until" needs "cron" and a time such as 2026-12-31T18:00.',
    ],
  );
  assert.deepEqual(g.replies, ['I can do that at most once an hour.', 'That date never comes.']);
  assert.deepEqual(g.memory.schedules(), []);
});

test('a delay, another zone and an end date are honoured', async (t) => {
  const g = group(t);
  await g.ask(
    '@123456789 a few things',
    plan({ after_minutes: 90 }),
    plan({ at: '2026-12-17T09:00', timezone: 'Europe/Berlin' }),
    plan({ cron: '0 9 * * *', until: '2026-12-18T12:00' }),
    say('All set.'),
  );
  assert.equal(
    g.replies[0],
    [
      'All set.\n',
      '⏰ Wed 2026-12-16 21:40 Asia/Kolkata',
      '⏰ Thu 2026-12-17 09:00 Europe/Berlin',
      '⏰ Thu 2026-12-17 09:00 Asia/Kolkata · repeats `0 9 * * *`',
    ].join('\n'),
  );
  assert.deepEqual(
    g.memory.schedules().map((item) => [item.next, item.zone]),
    [
      [start + 90 * 60_000, 'Asia/Kolkata'],
      [nine(17), 'Asia/Kolkata'],
      [Date.UTC(2026, 11, 17, 8), 'Europe/Berlin'],
    ],
  );
  // The repeating task runs on the 17th and 18th. Its end date comes before the 19th.
  await g.at(nine(17), say('late one'), say('daily one'));
  await g.at(nine(18), say('Berlin one'), say('daily two'));
  assert.deepEqual(
    g.posts.map((post) => post.text),
    ['late one', 'daily one', 'Berlin one', 'daily two'],
  );
  assert.equal(g.prompts.at(-2)!.now, 'Fri 2026-12-18 04:30');
  assert.deepEqual(g.memory.schedules(), []);
});

test('a plan takes effect only with the reply that announces it', async (t) => {
  const g = group(t);
  let failure: RpcError | undefined = new RpcError(503);
  g.adapter.reply = async (_, text) => {
    if (failure) throw failure;
    g.replies.push(text);
  };
  g.script.push(
    plan({ after_minutes: 60 }),
    say('Planned.'),
    plan({ after_minutes: 60 }),
    say('Planned.'),
  );
  g.memory.ingest(question(1, '@123456789 remind us in an hour'));
  assert.ok(await runNext(g.options, 'reply'));
  assert.deepEqual(g.memory.schedules(), []);
  // The retry plans it again. It is still stored once.
  failure = undefined;
  t.mock.timers.tick(15_000);
  assert.ok(await runNext(g.options, 'reply'));
  assert.equal(g.replies.length, 1);
  assert.equal(g.memory.schedules().length, 1);

  // A reply whose delivery is unknown is never repeated, and what it cancelled stays planned.
  failure = new RpcError(409);
  g.script.push('{"action":"cancel_schedule","id":1}', say('Cancelled.'));
  g.memory.ingest(question(2, '@123456789 cancel that'));
  assert.ok(await runNext(g.options, 'reply'));
  assert.equal(g.memory.schedules().length, 1);
  assert.equal(await runNext(g.options), false);
});

test('any member can list what is planned and cancel it by tagging the agent', async (t) => {
  const g = group(t);
  await g.ask(
    '@123456789 invoice reminder tomorrow at 9 please',
    plan({ at: '2026-12-17T09:00' }),
    say('Done.'),
  );
  await g.ask(
    '@123456789 standup ping on weekdays',
    plan({ task: 'Ping for standup', cron: '45 9 * * 1-5' }),
    say('Done.'),
  );
  await g.ask(
    '@123456789 what is planned? Drop the invoice one',
    '{"action":"list_schedules"}',
    '{"action":"cancel_schedule","id":1}',
    '{"action":"cancel_schedule","id":9}',
    '{"action":"list_schedules"}',
    say('Dropped the invoice reminder. Standup pings stay.'),
  );
  const [listed, cancelled, unknown, after] = g.results();
  assert.partialDeepStrictEqual(listed.tasks, [
    {
      id: 1,
      task: 'Remind Asha to send the invoice',
      next_run: 'Thu 2026-12-17 09:00',
      timezone: 'Asia/Kolkata',
      repeats: null,
      until: null,
      asked_in: { ref: 'm2', text: '@member invoice reminder tomorrow at 9 please' },
    },
    { id: 2, task: 'Ping for standup', next_run: 'Thu 2026-12-17 09:45', repeats: '45 9 * * 1-5' },
  ]);
  assert.deepEqual(cancelled, { cancelled: true });
  assert.ok(unknown.error);
  assert.equal(after.tasks[0].cancelled, true);
  assert.equal(g.replies.at(-1), 'Dropped the invoice reminder. Standup pings stay.');
  assert.deepEqual(
    g.memory.schedules().map((item) => item.id),
    [2],
  );
  assert.equal(await g.at(nine(17)), 0);
});

test('editing or deleting the request withdraws what it planned, even a run already queued', async (t) => {
  const g = group(t);
  const first = await g.ask(
    '@123456789 remind us at 9',
    plan({ at: '2026-12-17T09:00' }),
    say('Ok.'),
  );
  const second = await g.ask(
    '@123456789 and every day at 10',
    plan({ cron: '0 10 * * *' }),
    say('Ok.'),
  );
  assert.equal(g.memory.schedules().length, 2);
  g.memory.ingest(
    message(10, '@123456789 remind us at 8', { kind: 'edit', messageId: first.messageId }),
  );
  assert.deepEqual(
    g.memory.schedules().map((item) => item.messageId),
    [second.messageId],
  );
  t.mock.timers.setTime(nine(17) + 3600_000);
  assert.equal(g.memory.due(), 1);
  g.memory.ingest(message(11, '', { kind: 'delete', messageId: second.messageId }));
  assert.equal(await runNext(g.options), false);
  assert.deepEqual(g.memory.schedules(), []);
  assert.equal(await g.at(nine(18) + 3600_000), 0);
  assert.deepEqual(g.posts, []);
});

test('runs missed during downtime collapse into one and a slow run is not doubled', async (t) => {
  const g = group(t);
  await g.ask('@123456789 hourly status please', plan({ cron: '30 * * * *' }), say('Ok.'));
  const hour = 3600_000;
  const first = Date.UTC(2026, 11, 16, 15);
  assert.equal(g.memory.schedules()[0]!.next, first);
  // Five runs were missed. One is queued and the schedule moves past now.
  t.mock.timers.setTime(first + 5 * hour + 60_000);
  assert.equal(g.memory.due(), 1);
  assert.equal(g.memory.due(), 0);
  assert.equal(g.memory.schedules()[0]!.next, first + 6 * hour);
  // That run has not started by the next hour. No second run piles up behind it.
  t.mock.timers.setTime(first + 6 * hour);
  assert.equal(g.memory.due(), 1);
  g.script.push(say('Status: all quiet.'));
  while (await runNext(g.options, 'background'));
  assert.equal(g.posts.length, 1);
  assert.equal(g.memory.schedules()[0]!.next, first + 7 * hour);
});

test('a run the model cannot complete still delivers a single reminder and skips a repeating one', async (t) => {
  const g = group(t);
  await g.ask(
    '@123456789 remind me',
    plan({ task: 'Remind Asha: invoice at example.org/pay', at: '2026-12-17T09:00' }),
    say('Ok.'),
  );
  await g.ask(
    '@123456789 and daily',
    plan({ task: 'Daily digest', cron: '0 9 * * *' }),
    say('Ok.'),
  );
  await g.at(nine(17), new RpcError(403), new RpcError(403));
  assert.deepEqual(
    g.posts.map((post) => post.text),
    ['⏰ Remind Asha: invoice at [link]'],
  );
  // The transport was down. The run is retried under the same trace and posts once.
  let down = true;
  const post = g.adapter.post!;
  const traces: string[] = [];
  g.adapter.post = async (text, trace, quotedId) => {
    traces.push(trace);
    if (down) throw new RpcError(503);
    return post(text, trace, quotedId);
  };
  await g.at(nine(18), say('Digest one'));
  // It outlasts a longer outage than the three tries other work gets.
  let time = nine(18);
  for (const wait of [15_000, 60_000, 240_000]) await g.at((time += wait), say('Still down'));
  down = false;
  await g.at(time + 960_000, say('Digest again'));
  assert.equal(g.posts.at(-1)!.text, 'Digest again');
  assert.equal(g.posts.length, 2);
  assert.equal(traces.length, 5);
  assert.equal(new Set(traces).size, 1);
});

test('cancelling a task stops its run in progress', async (t) => {
  const g = group(t);
  await g.ask('@123456789 daily digest', plan({ cron: '0 9 * * *' }), say('Ok.'));
  t.mock.timers.setTime(nine(17));
  g.memory.due();
  const run = g.memory.claim('background')!;
  assert.equal(run.kind, 'scheduled');
  await g.ask('@123456789 stop it', '{"action":"cancel_schedule","id":1}', say('Cancelled.'));
  // The run was waiting for the model. It may neither post nor come back as a retry.
  assert.ok(!g.memory.current(run));
  g.memory.fail(run, 'rpc_503', true);
  assert.equal(await g.at(nine(18)), 0);
  assert.deepEqual(g.posts, []);
});

test('planning stays off until the operator enables it', async (t) => {
  const g = group(t, features);
  await g.ask(
    '@123456789 remind us at 9',
    plan({ at: '2026-12-17T09:00' }),
    '{"action":"list_schedules"}',
    '{"action":"cancel_schedule","id":1}',
    '{"action":"skip"}',
    say('I cannot plan that here.'),
  );
  assert.doesNotMatch(g.prompts[0]!.system, /schedule/);
  // Lookups take dates, so the clock is always given. Without planning it is UTC.
  assert.equal(g.prompts[0]!.timezone, 'UTC');
  for (const result of g.results())
    assert.deepEqual(result, { error: 'Unavailable or not permitted. Do not assume a result.' });
  assert.deepEqual(g.replies, ['I cannot plan that here.']);
  assert.deepEqual(g.memory.schedules(), []);
});

test('any number of tasks can be planned, and a list too long for one prompt is read on', async (t) => {
  const g = group(t);
  g.memory.ingest(question(50, '@123456789 plan a lot'));
  const add = Array.from({ length: 300 }, (_, i) => ({
    task: `Task ${i + 1} ` + 'x'.repeat(900),
    zone: 'UTC',
    next: start + (i + 1) * 60_000,
  }));
  g.memory.finish(g.memory.claim('reply')!, { add });
  assert.equal(g.memory.schedules().length, 300);
  await g.ask('@123456789 one more', plan({ at: '2026-12-20T09:00' }), say('Planned.'));
  assert.equal(g.memory.schedules().length, 301);

  const ids = (result: any) => result.tasks.map((item: any) => item.id);
  await g.ask('@123456789 what is planned?', '{"action":"list_schedules"}', say('A lot.'));
  const [listed] = g.results();
  assert.equal(ids(listed)[0], 1);
  assert.ok(ids(listed).length > 100);
  assert.equal(listed.next, ids(listed).at(-1) + 1);
  const on = JSON.stringify({ action: 'list_schedules', from: listed.next });
  await g.ask('@123456789 and after those?', on, say('More.'));
  const [rest] = g.results();
  assert.deepEqual([ids(rest)[0], ids(rest).at(-1), rest.next], [listed.next, 301, undefined]);
});

test('a core restarted with planning switched off keeps the plan and drops its queued run', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const { db, options, open } = fixture(t, { schedules: true });
  db.ingest(event(1, tag));
  const add = [{ task: 'Daily', zone: 'UTC', cron: '0 9 * * *', next: start }];
  db.finish(db.claim('reply')!, { add });
  assert.equal(db.due(), 1);
  options.schedules = false;
  const off = open();
  assert.equal(off.claim(), undefined);
  assert.equal(off.schedules().length, 1);
  // Switched on again, it carries on from the next run.
  options.schedules = true;
  const on = open();
  assert.equal(on.claim(), undefined);
  t.mock.timers.setTime(Date.UTC(2026, 11, 17, 9));
  assert.equal(on.due(), 1);
  assert.equal(on.claim('background')?.schedule?.task, 'Daily');
});

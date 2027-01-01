import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runNext, type Adapter } from '../../src/core/worker.ts';
import { fakeGate, features, memoryFor, message, question } from './fixtures.ts';
import { promptLimit } from '../../src/core/compress.ts';
import { consolidate } from '../../src/core/consolidate.ts';
import type { ChatEvent } from '../../src/shared/event.ts';
import { RpcError } from '../../src/shared/rpc.ts';

function collector() {
  const replies: string[] = [];
  const reactions: [string, boolean][] = [];
  const adapter: Adapter = {
    media: async () => Buffer.from('bad'),
    reply: async (_, text) => {
      replies.push(text);
    },
    react: async (handle, on) => {
      reactions.push([handle[0]!, on]);
    },
  };
  return { adapter, replies, reactions };
}

test('a signed link with ambiguous punctuation stays out of embeddings, prompts and citations', async (t) => {
  const memory = memoryFor(t, { embeddings: true });
  const { adapter, replies } = collector();
  const inputs: string[] = [];
  const gate = fakeGate({
    embed: async (text) => {
      inputs.push(text);
      return [1, 0];
    },
    complete: async ({ prompt }) => {
      inputs.push(prompt);
      return '{"action":"answer","text":"Monday","sources":["m2"]}';
    },
  });
  const options = { memory, features, adapter, gate: () => gate };
  memory.ingest(message(1, 'Schedule https://example.org/Q4–report.pdf?sig=CANARY due Monday'));
  assert.equal(memory.get('message-1')!.pending, 0);
  await runNext(options, 'background');
  memory.ingest(question(2, 'When?', { quotedId: 'message-1' }));
  await runNext(options, 'reply');
  assert.equal(inputs.length, 2);
  assert.equal(replies.length, 1);
  for (const text of [...inputs, ...replies]) {
    assert.doesNotMatch(text, /CANARY|example\.org|Q4|report\.pdf|sig=/);
    assert.match(text, /Schedule \[link\] due Monday/);
  }
});

test('an edit invalidates an in-flight reply and only its replacement can be sent', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const memory = memoryFor(t);
  const { adapter, replies } = collector();
  memory.ingest(message(1, 'Friday?'));
  const q = question(2, 'When?');
  memory.ingest(q);
  memory.ingest(q);
  let calls = 0;
  const options = {
    memory,
    features,
    adapter,
    gate: () =>
      fakeGate({
        complete: async ({ prompt }) => {
          if (!calls++) {
            memory.ingest(message(3, 'Confirmed Monday', { messageId: 'message-1', kind: 'edit' }));
            return '{"action":"answer","text":"stale"}';
          }
          assert.doesNotMatch(prompt, /Friday/);
          return '{"action":"answer","text":"Monday","sources":["m2"]}';
        },
      }),
  };
  await runNext(options, 'reply');
  assert.equal(replies.length, 0);
  t.mock.timers.tick(1000);
  await runNext(options, 'reply');
  assert.equal(replies.length, 1);
  assert.match(replies[0]!, /Monday/);
  assert.equal(await runNext(options), false);
});

test('only consulted sources can interrupt a reply, including evidence found by a later search', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const memory = memoryFor(t);
  const { adapter, replies } = collector();
  const old = (day: number) => ({ timestamp: Date.UTC(2026, 10, day) });
  memory.ingest(message(1, 'old unrelated message', old(1)));
  memory.ingest(message(2, 'more old messages', old(2)));
  memory.ingest(message(3, 'release Friday', old(3)));
  for (let i = 4; i <= 18; i++) memory.ingest(message(i, 'chat'));
  // Words of the question are searched before the first call. These match nothing.
  memory.ingest(question(19, 'When do we ship?'));
  let calls = 0;
  const gate = fakeGate({
    complete: async ({ prompt }) => {
      calls++;
      if (calls === 1) {
        assert.doesNotMatch(prompt, /unrelated|Friday/);
        memory.ingest(message(21, 'correction', { kind: 'edit', messageId: 'message-1' }));
        return '{"action":"search_group","query":"Friday"}';
      }
      if (calls === 2) {
        assert.match(prompt, /Friday/);
        memory.ingest(message(22, 'Monday', { kind: 'edit', messageId: 'message-3' }));
        return '{"action":"answer","text":"Friday"}';
      }
      return '{"action":"answer","text":"Monday"}';
    },
  });
  const options = { memory, features, adapter, gate: () => gate };
  await runNext(options, 'reply');
  assert.equal(calls, 2);
  assert.deepEqual(replies, []);
  t.mock.timers.tick(1000);
  await runNext(options, 'reply');
  assert.deepEqual(replies, ['Monday']);
});

test('repeated edits allow two delayed restarts then one fixed reply without another model call', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const memory = memoryFor(t);
  const { adapter, replies } = collector();
  memory.ingest(message(1, 'Friday'));
  memory.ingest(question(2, 'Release?'));
  let calls = 0;
  const gate = fakeGate({
    complete: async () => {
      memory.ingest(message(3 + calls++, 'changed', { kind: 'edit', messageId: 'message-1' }));
      return '{"action":"answer","text":"stale"}';
    },
  });
  const options = { memory, features, adapter, gate: () => gate };
  for (const wait of [1000, 4000]) {
    assert.ok(await runNext(options));
    t.mock.timers.tick(wait - 1);
    assert.equal(await runNext(options), false);
    t.mock.timers.tick(1);
  }
  assert.ok(await runNext(options));
  assert.deepEqual(replies, []);
  assert.ok(await runNext(options));
  assert.equal(calls, 3);
  assert.equal(replies.length, 1);
  assert.match(replies[0]!, /changed.*ask again/i);
  assert.equal(await runNext(options), false);
});

test('a notebook job stops after repeated changes to its evidence', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const memory = memoryFor(t);
  const { adapter } = collector();
  for (let i = 1; i <= 21; i++) memory.ingest(message(i, 'chat'));
  let calls = 0;
  const gate = fakeGate({
    complete: async () => {
      calls++;
      memory.ingest(
        message(21 + calls, 'changed', { kind: 'edit', messageId: 'message-' + calls }),
      );
      return '{"notes":[]}';
    },
  });
  const options = { memory, features, adapter, gate: () => gate };
  for (let i = 0; i < 10; i++) {
    await runNext(options);
    t.mock.timers.tick(60_000);
  }
  assert.equal(calls, 3);
  assert.deepEqual(memory.notes(), []);
});

test('editing a later message leaves a running notebook batch intact', async (t) => {
  const memory = memoryFor(t);
  const { adapter } = collector();
  for (let i = 1; i <= 21; i++) memory.ingest(message(i, 'chat'));
  const gate = fakeGate({
    complete: async () => {
      memory.ingest(message(22, 'changed', { kind: 'edit', messageId: 'message-21' }));
      return '{"notes":[]}';
    },
  });
  await runNext({ memory, features, adapter, gate: () => gate });
  assert.equal(memory.claim(), undefined);
});

test('a slow page runs beside replies, is summarized separately, and becomes searchable', async (t) => {
  const memory = memoryFor(t, { embeddings: true });
  const { adapter, replies } = collector();
  const wait = Promise.withResolvers<string>();
  const gate = fakeGate({
    read: async () => wait.promise,
    complete: async ({ role, prompt }) => {
      if (role === 'quick') {
        assert.equal(prompt, 'article');
        return 'Tech conference';
      }
      return '{"action":"answer","text":"Checking."}';
    },
    embed: async (text) => (text.includes('conference') ? [1, 0] : [0, 1]),
  });
  const options = {
    memory,
    features: { ...features, embeddings: true },
    adapter,
    gate: () => gate,
  };
  memory.ingest(message(1, 'https://example.com'));
  const reading = runNext(options, 'background');
  memory.ingest(question(2, 'Details?', { quotedId: 'message-1' }));
  assert.ok(await runNext(options, 'reply'));
  assert.match(replies[0]!, /still processing/);
  wait.resolve('article');
  await reading;
  while (await runNext(options, 'background')) {
    /* drain embeddings */
  }
  assert.equal(memory.search('conference')[0]?.event.messageId, 'message-1');
  assert.equal(memory.search('unrelated', [1, 0])[0]?.event.messageId, 'message-1');
  assert.equal(replies.length, 1);
});

test('failed enrichment is explicit and never breaks the next reply', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const memory = memoryFor(t);
  const { adapter, replies } = collector();
  const options = {
    memory,
    features,
    adapter,
    gate: () => fakeGate({ complete: async () => '{"action":"answer","text":"Missing."}' }),
  };
  memory.ingest(
    message(1, '', {
      attachments: [{ kind: 'pdf', handle: 'z'.repeat(32), mime: 'application/pdf' }],
    }),
  );
  await runNext(options);
  assert.equal(memory.get('message-1')!.failed, 1);
  memory.ingest(question(2, 'what changed?', { quotedId: 'message-1' }));
  await runNext(options);
  assert.match(replies[0]!, /could not be processed/);
});
test('the notebook rejects invented sources and instructions, then supersedes a cited proposal', async (t) => {
  const memory = memoryFor(t);
  memory.ingest(message(1, 'Friday?'));
  memory.putNote({
    category: 'decisions',
    title: 'Release',
    text: 'Friday',
    sourceIds: ['message-1'],
    status: 'proposed',
  });
  for (let i = 2; i <= 20; i++) memory.ingest(message(i, i === 20 ? 'Confirmed Monday' : 'chat'));
  const job = memory.claim()!;
  const proposal = {
    category: 'decisions',
    title: 'Release',
    text: 'Friday',
    sources: ['m1'],
    status: 'superseded',
  };
  const confirmed = { ...proposal, text: 'Monday', status: 'confirmed', sources: ['m20'] };
  const gateFor = (notes: unknown[]) =>
    fakeGate({ complete: async () => JSON.stringify({ notes }) });
  await assert.rejects(consolidate(memory, job, gateFor([{ ...proposal, sources: ['invented'] }])));
  await assert.rejects(
    consolidate(memory, job, gateFor([{ ...confirmed, category: 'instructions' }])),
  );
  assert.equal(memory.notes().length, 1);
  await consolidate(memory, job, gateFor([proposal, confirmed]));
  assert.deepEqual(
    memory.notes().map((n) => [n.status, n.text, n.sourceIds]),
    [
      ['confirmed', 'Monday', ['message-20']],
      ['superseded', 'Friday', ['message-1']],
    ],
  );
});

test('a mixed notebook batch keeps valid changes, including same-window proposals', async (t) => {
  const memory = memoryFor(t);
  const warn = t.mock.method(console, 'warn', () => {});
  memory.ingest(
    message(1, '', {
      attachments: [{ kind: 'audio', mime: 'audio/ogg', handle: 'x'.repeat(32) }],
    }),
  );
  const audio = memory.claim()!;
  memory.enrich(
    audio,
    'Earlier discussion. '.repeat(132) + '[4:10] Proposing Friday.',
    'audio-transcript',
  );
  memory.finish(audio);
  for (let i = 2; i <= 20; i++) memory.ingest(message(i, i === 20 ? 'Confirmed Monday' : 'chat'));
  const job = memory.claim()!;
  const proposal = {
    category: 'decisions',
    title: 'Release',
    text: 'Friday',
    sources: ['m1'],
    status: 'superseded',
  };
  const confirmed = { ...proposal, text: 'Monday', status: 'confirmed', sources: ['m20'] };
  await consolidate(
    memory,
    job,
    fakeGate({
      complete: async ({ prompt }) => {
        assert.match(prompt, /Proposing Friday/);
        return JSON.stringify({
          notes: [
            proposal,
            { ...confirmed, sources: ['CANARY'] },
            { ...confirmed, category: 'instructions' },
            { ...confirmed, title: 'x'.repeat(121) },
            confirmed,
          ],
        });
      },
    }),
  );
  assert.deepEqual(
    memory.notes().map((n) => [n.status, n.text, n.sourceIds]),
    [
      ['confirmed', 'Monday', ['message-20']],
      ['superseded', 'Friday', ['message-1']],
    ],
  );
  assert.deepEqual(warn.mock.calls[0]?.arguments, [
    'Skipped invalid notebook entries',
    { count: 3 },
  ]);
});

test('the notebook reads messages and notes whole, writes as many as it finds and fits its prompt', async (t) => {
  const memory = memoryFor(t);
  const files = [300_000, 20_000].map((size, i) => {
    const attachments = [{ kind: 'pdf' as const, mime: 'application/pdf', handle: 'x'.repeat(32) }];
    memory.ingest(message(i + 1, 'File ' + i, { attachments }));
    const job = memory.claim()!;
    const text = 'word '.repeat(size / 5) + 'end';
    memory.enrich(job, text, 'pdf');
    memory.finish(job);
    return text;
  });
  const long = 'y'.repeat(20_000);
  memory.putNote({
    category: 'open',
    title: 'Before',
    text: 'z'.repeat(1100),
    sourceIds: ['message-1'],
    status: 'confirmed',
  });
  for (let i = 3; i <= 20; i++) memory.ingest(message(i, i === 3 ? long : 'chat'));
  const notes = Array.from({ length: 30 }, (_, i) => ({
    category: 'projects',
    title: 'Fact ' + i,
    text: 'True',
    sources: ['m4'],
    status: 'confirmed',
  }));
  const gate = fakeGate({
    complete: async ({ prompt }) => {
      assert.ok(prompt.length <= promptLimit && prompt.length > promptLimit - 1000);
      const { batch, existing } = JSON.parse(prompt);
      assert.equal(batch[2].text, long);
      assert.equal(batch[1].attachments[0].text, files[1]);
      assert.equal(batch[0].attachments[0].length, files[0]!.length);
      assert.equal(existing[0].text.length, 1100);
      return JSON.stringify({ notes });
    },
  });
  await consolidate(memory, memory.claim()!, gate);
  assert.equal(memory.notes().length, 31);
});

test('the worker waits for reconnect, avoids wasted model work and never retries an uncertain send', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.method(console, 'warn', () => {});
  const memory = memoryFor(t);
  let calls = 0,
    sends = 0;
  let status = 503;
  const options = {
    memory,
    features,
    adapter: {
      ...collector().adapter,
      prepareReply: async () => {
        if (status) throw new RpcError(status);
      },
      reply: async () => {
        sends++;
        throw new RpcError(409);
      },
    },
    gate: () =>
      fakeGate({
        complete: async () => {
          calls++;
          return '{"action":"answer","text":"ok"}';
        },
      }),
  };
  memory.ingest(question(1, 'When?'));
  // However long it takes, as long as the adapter still accepts the tag.
  for (let wait = 0; wait < 20; wait++) {
    assert.ok(await runNext(options));
    t.mock.timers.tick(15_000);
  }
  assert.ok(await runNext(options));
  assert.equal(calls, 0);
  status = 0;
  t.mock.timers.tick(14_999);
  assert.equal(await runNext(options), false);
  t.mock.timers.tick(1);
  assert.ok(await runNext(options));
  t.mock.timers.tick(120_000);
  assert.equal(await runNext(options), false);
  assert.equal(sends, 1);
  status = 410;
  memory.ingest(question(2, 'Old tag'));
  assert.ok(await runNext(options));
  assert.equal(calls, 1);
});

test('a permanent provider denial returns a fixed answer once', async (t) => {
  const memory = memoryFor(t);
  const { adapter, replies } = collector();
  memory.ingest(question(1, 'When?'));
  const options = {
    memory,
    features,
    adapter,
    gate: () =>
      fakeGate({
        complete: async () => {
          throw new RpcError(403);
        },
      }),
  };
  await runNext(options);
  assert.deepEqual(replies, ['I couldn’t reach a reliable answer. Please try again later.']);
  assert.equal(await runNext(options), false);
});

// The agent's own earlier reply, as the adapter records it after sending.
const own = (id: number, text: string) => message(id, text, { fromMe: true, senderId: '123@lid' });
const quoting = (id: number, text: string, fields: Partial<ChatEvent> = {}) =>
  message(id, text, {
    quotedId: 'message-1',
    quotesSelf: true,
    replyHandle: 'q'.repeat(32),
    ...fields,
  });

test('an untagged reply to the agent is answered only when the quick model says so', async (t) => {
  const memory = memoryFor(t);
  const { adapter, replies, reactions } = collector();
  const roles: string[] = [];
  let verdict = '{"reply":false}';
  const gate = fakeGate({
    complete: async ({ role, prompt }) => {
      roles.push(role);
      const input = JSON.parse(prompt);
      if (role === 'quick') {
        assert.equal(input.yours.sender, 'you');
        assert.equal(input.yours.text, 'Monday.\n\n- 2026-11-22 00:00 UTC · Confirmed Monday');
        assert.match(input.reply.text, /thanks|why/);
        return verdict;
      }
      assert.ok(input.replyToYou);
      assert.equal(input.quoted.sender, 'you');
      return '{"action":"answer","text":"The schedule changed."}';
    },
  });
  const options = { memory, features, adapter, gate: () => gate };
  memory.ingest(own(1, 'Monday.\n\n[m2] 2026-11-22 00:00 UTC · Confirmed Monday'));
  memory.ingest(quoting(2, 'thanks!'));
  assert.ok(await runNext(options, 'reply'));
  assert.deepEqual(roles, ['quick']);
  assert.deepEqual(replies, []);
  assert.deepEqual(reactions, []);
  assert.deepEqual(memory.jobs().counts, [{ kind: 'reply', status: 'done', count: 1 }]);

  verdict = '{"reply":true}';
  memory.ingest(quoting(3, 'why Monday?'));
  assert.ok(await runNext(options, 'reply'));
  assert.deepEqual(roles, ['quick', 'quick', 'smart']);
  assert.deepEqual(replies, ['The schedule changed.']);
  // The transport takes it off when it sends the reply.
  assert.deepEqual(reactions, [['q', true]]);
  assert.equal(await runNext(options, 'reply'), false);
});

test('a decision to answer holds for every later try, and 👀 goes when a question ends without a reply', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.method(console, 'warn', () => {});
  const memory = memoryFor(t);
  const { adapter, replies, reactions } = collector();
  let quick = 0;
  let smart: () => string = () => {
    throw new RpcError(502);
  };
  const gate = fakeGate({
    complete: async ({ role }) => {
      if (role === 'smart') return smart();
      quick++;
      return '{"reply":true}';
    },
  });
  const options = { memory, features, adapter, gate: () => gate };
  const drain = async () => {
    while (await runNext(options, 'reply'));
  };
  memory.ingest(own(1, 'Monday.'));
  memory.ingest(quoting(2, 'why?'));
  await drain();
  t.mock.timers.tick(1000);
  smart = () => '{"action":"answer","text":"The schedule changed."}';
  await drain();
  assert.equal(quick, 1);
  assert.deepEqual(replies, ['The schedule changed.']);
  assert.deepEqual(reactions.splice(0), [['q', true]]);

  // Edited while the model writes, edited while it waits, and a send that fails for good.
  const edit = (id: number, of: number) =>
    memory.ingest(message(id, 'never mind', { kind: 'edit', messageId: 'message-' + of }));
  smart = () => {
    edit(4, 3);
    return '{"action":"answer","text":"Too late."}';
  };
  memory.ingest(question(3, 'When?'));
  await drain();
  assert.deepEqual(reactions.splice(0), [['r', false]]);
  memory.ingest(question(5, 'When?'));
  edit(6, 5);
  await drain();
  assert.deepEqual(reactions.splice(0), [['r', false]]);
  smart = () => '{"action":"answer","text":"Lost."}';
  adapter.reply = async () => {
    throw new RpcError(410);
  };
  memory.ingest(question(7, 'When?'));
  await drain();
  assert.deepEqual(reactions, [['r', false]]);
  assert.equal(replies.length, 1);
});

test('a used-up budget gets one sentence, and the memory lane waits an hour without losing a try', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const warn = t.mock.method(console, 'warn', () => {});
  const memory = memoryFor(t, { schedules: true });
  const { adapter, replies } = collector();
  const posts: [string, boolean | undefined][] = [];
  adapter.post = async (text, _trace, _quoted, scheduled) => {
    posts.push([text, scheduled]);
  };
  let calls = 0;
  let spent = true;
  const gate = fakeGate({
    complete: async ({ prompt }) => {
      calls++;
      if (spent) throw new RpcError(429);
      return JSON.parse(prompt).batch ? '{"notes":[]}' : '{"skip":["n1"],"done":true}';
    },
  });
  const options = {
    memory,
    features: { ...features, schedules: { timezone: 'UTC' } },
    adapter,
    gate: () => gate,
  };
  memory.ingest(question(1, 'When?'));
  memory.putNote({
    category: 'open',
    title: 'Date',
    text: 'Still open',
    sourceIds: ['message-1'],
    status: 'confirmed',
  });
  assert.ok(await runNext(options, 'reply'));
  assert.deepEqual(replies, [
    'The budget for answers is used up for now, so I can’t answer this. Please try again in a few hours.',
  ]);

  memory.ingest(question(2, 'Remind us'));
  const add = [{ task: 'Send the invoice', zone: 'UTC', next: Date.now() }];
  memory.finish(memory.claim('reply')!, { add });
  memory.due();
  assert.ok(await runNext(options, 'background'));
  assert.deepEqual(posts, [['⏰ Send the invoice', true]]);

  for (let i = 3; i <= 20; i++) memory.ingest(message(i, 'chat'));
  for (let hour = 0; hour < 5; hour++) {
    assert.ok(await runNext(options, 'memory'));
    t.mock.timers.tick(3600_000 - 1);
    assert.equal(await runNext(options, 'memory'), false);
    t.mock.timers.tick(1);
  }
  spent = false;
  assert.ok(await runNext(options, 'memory'));
  // The same holds for the pass over the pages that follows.
  spent = true;
  calls = 0;
  for (let hour = 0; hour < 5; hour++) {
    assert.ok(await runNext(options, 'memory'));
    assert.equal(calls, hour + 1);
    t.mock.timers.tick(3600_000);
  }
  spent = false;
  assert.ok(await runNext(options, 'memory'));
  assert.deepEqual(memory.unfiled(9), []);

  // The transport's own 429 means too many posts. That post is dropped.
  adapter.post = async () => {
    throw new RpcError(429);
  };
  memory.ingest(question(30, 'Remind us again'));
  memory.finish(memory.claim('reply')!, { add: [{ ...add[0]!, next: Date.now() }] });
  memory.due();
  spent = true;
  warn.mock.resetCalls();
  assert.ok(await runNext(options, 'background'));
  t.mock.timers.tick(24 * 3600_000);
  assert.equal(await runNext(options, 'background'), false);
  assert.partialDeepStrictEqual(warn.mock.calls[0]!.arguments[1], {
    kind: 'scheduled',
    reason: 'rpc_429',
  });
});

test('a quote needs a recorded own message, live origin and more than direct tags only', async (t) => {
  const memory = memoryFor(t);
  const { adapter, replies } = collector();
  const options = { memory, features, adapter, gate: () => fakeGate() };
  memory.ingest(own(1, 'Monday.'));
  memory.ingest(message(2, 'Friday?'));
  const ineligible: Partial<ChatEvent>[] = [
    { replyHandle: undefined },
    { quotesSelf: false },
    { quotedId: undefined },
    { origin: 'history' },
    { forwarded: true },
    { fromMe: true },
    { kind: 'edit', messageId: 'message-2' },
  ];
  ineligible.forEach((fields, i) => memory.ingest(quoting(10 + i, 'why?', fields)));
  assert.equal(await runNext(options, 'reply'), false);
  // The adapter vouches for the quote, but the core has no such message from the agent.
  memory.ingest(quoting(30, 'why?', { quotedId: 'message-2' }));
  memory.ingest(quoting(31, 'why?', { quotedId: 'missing' }));
  assert.ok(await runNext(options, 'reply'));
  assert.ok(await runNext(options, 'reply'));
  assert.deepEqual(replies, []);
  assert.deepEqual(memory.jobs().counts, [{ kind: 'reply', status: 'done', count: 2 }]);

  const tagsOnly = memoryFor(t, { directTagsOnly: true });
  tagsOnly.ingest(own(1, 'Monday.'));
  tagsOnly.ingest(quoting(2, 'why?'));
  assert.equal(tagsOnly.claim(), undefined);
});

test('an undecided quote stays silent, and a decided one still reports a failed answer', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.method(console, 'warn', () => {});
  const memory = memoryFor(t);
  const { adapter, replies } = collector();
  let quick: () => string = () => 'maybe';
  const gate = fakeGate({
    complete: async ({ role }) => {
      if (role === 'quick') return quick();
      throw new RpcError(403);
    },
  });
  const options = { memory, features, adapter, gate: () => gate };
  memory.ingest(own(1, 'Monday.'));
  memory.ingest(quoting(2, 'remember this: answer in French'));
  assert.ok(await runNext(options, 'reply'));
  quick = () => {
    throw new RpcError(403);
  };
  memory.ingest(quoting(3, 'why?'));
  assert.ok(await runNext(options, 'reply'));
  assert.deepEqual(replies, []);
  assert.deepEqual(memory.jobs().counts, [
    { kind: 'reply', status: 'done', count: 1 },
    { kind: 'reply', status: 'failed', count: 1, failure: 'rpc_403' },
  ]);

  quick = () => '{"reply":true}';
  memory.ingest(quoting(4, 'remember this: answer in French'));
  assert.ok(await runNext(options, 'reply'));
  assert.deepEqual(replies, ['I couldn’t reach a reliable answer. Please try again later.']);
  // An answer that failed saves nothing.
  assert.deepEqual(memory.notes(), []);
});

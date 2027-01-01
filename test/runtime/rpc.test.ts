import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { coreServer } from '../../src/core/server.ts';
import { adapterClient, adapterServer, delivery, mediaLimit } from '../../src/runtime/adapter.ts';
import { importText } from '../../src/runtime/import.ts';
import { gateServers } from '../../src/gate/server.ts';
import { Audit, newTrace } from '../../src/gate/audit.ts';
import { Sources } from '../../src/gate/sources.ts';
import { callLocal, listenLocal, rpcServer } from '../../src/shared/rpc.ts';
import {
  AdapterUnavailable,
  AmbiguousSend,
  InvalidCapability,
  maxOutgoing,
  Throttled,
  TooLarge,
} from '../../src/shared/adapter.ts';
import { fakeGate, memoryFor, message, question } from '../core/fixtures.ts';

async function setup(
  t: TestContext,
  fetchImportedLinks = false,
  options: Partial<Parameters<typeof adapterServer>[0]> = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'ipc-'));
  const groupId = 'unit-test';
  const memory = memoryFor(t, { fetchImportedLinks });
  const core = { token: 'c'.repeat(32), socketPath: join(dir, 'core') };
  const gate = { token: 'g'.repeat(32), socketPath: join(dir, 'gate') };
  const adapter = { token: 'a'.repeat(32), socketPath: join(dir, 'adapter') };
  const importToken = 'i'.repeat(32);
  const audit = new Audit(':memory:', 1),
    sources = new Sources(':memory:', groupId);
  const broker = gateServers({
    audit,
    sources,
    models: () => fakeGate(),
    resolveReply: async () => {
      throw new Error('Offline DNS');
    },

    coreToken: 'm'.repeat(32),
    adapterToken: gate.token,
    importToken,
    pages: true,
    search: false,
    fetchImportedLinks,
  });
  const receiver = coreServer(memory, groupId, core.token, importToken, 'm'.repeat(64));
  const sent: string[] = [];
  const sender = adapterServer(
    {
      media: async (handle) => Buffer.from(handle),
      reply: async (_, text) => {
        sent.push(text);
      },
      ...options,
    },
    adapter.token,
    gate,
  );
  t.after(() => {
    sender.close();
    receiver.close();
    broker.adapter.close();
    sources.close();
    audit.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await listenLocal(receiver, core.socketPath);
  await listenLocal(sender, adapter.socketPath);
  await listenLocal(broker.adapter, gate.socketPath);
  return {
    core,
    gate,
    adapter,
    memory,
    sent,
    sources,
    deliver: delivery(groupId, core, gate),
    config: {
      groupId,
      core: { ...core, token: importToken },
      gate: { ...gate, token: importToken },
      dayFirst: true,
      offsetMinutes: 0,
      commit: false,
      includeOverlaps: false,
    },
  };
}

test('only normalized scoped events and bound handles reach the adapter and memory', async (t) => {
  const { deliver, core, adapter, memory, sent, sources } = await setup(t);
  const q = question(1, 'See https://example.org/ok');
  await assert.rejects(deliver({ ...q, groupId: 'other' }), { status: 403 });
  await assert.rejects(callLocal(core, '/v1/events', { ...q, groupId: 'other' }), { status: 403 });
  assert.equal(sources.find('https://example.org/ok'), undefined);
  await Promise.all([deliver(q), deliver(q)]);
  assert.ok(sources.find('https://example.org/ok'));
  assert.equal(memory.recent(10).length, 1);
  const stored = memory.get(q.messageId)!.event;
  assert.doesNotMatch(JSON.stringify(stored), /@lid/);
  await deliver(message(2, 'Same person', { mentions: [q.senderId] }));
  const next = memory.get('message-2')!.event;
  assert.equal(next.senderId, stored.senderId);
  assert.deepEqual(next.mentions, [stored.senderId]);
  const handle = q.replyHandle!;
  for (const [path, extra] of [
    ['/v1/reply', { text: 'send', trace: newTrace(), groupId: 'elsewhere' }],
    ['/v1/media', { url: 'https://example.org' }],
  ] as const) {
    await assert.rejects(callLocal(adapter, path, { handle, ...extra }), { status: 400 });
  }
  const client = adapterClient(adapter);
  assert.equal((await client.media(handle)).toString(), handle);
  await client.reply(handle, 'Unapproved https://other.com', newTrace());
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0]!, /other\.com/);
  assert.match(sent[0]!, /withheld/);
  await client.reply('d'.repeat(32), 'See https://example.org/ok', newTrace());
  assert.match(sent[1]!, /withheld/);
  assert.doesNotMatch(sent[1]!, /example/);
});

test('an aged retry after partial delivery removes live read access before core ingestion', async (t) => {
  const { core, gate, deliver, memory, sources } = await setup(t);
  const url = 'https://example.org/draft';
  const event = message(1, 'Schedule ' + url);
  const first = delivery(event.groupId, { ...core, token: 'x'.repeat(32) }, gate);
  await assert.rejects(first(event));
  assert.ok(sources.find(url));
  assert.equal(memory.get(event.messageId), undefined);

  await deliver({ ...event, origin: 'history' });
  assert.equal(memory.get(event.messageId)?.event.origin, 'history');
  assert.equal(memory.claim(), undefined);
  assert.equal(sources.find(url), undefined);
  assert.match(sources.find(url, true)!, /^history /);
  await deliver(event);
  assert.equal(sources.find(url), undefined);
});

test('a local export previews without mutation, flags overlap, deduplicates and never answers tags', async (t) => {
  const { memory, config, sources } = await setup(t);
  const text =
    '22/11/26, 00:01 - Jordan: overlap\n22/11/26, 00:03 - Jordan: @agent https://example.org/a';
  memory.ingest(message(1, 'overlap'));
  const preview = await importText(text, config);
  assert.equal(preview.possibleOverlaps, 1);
  assert.equal(preview.selected, 1);
  assert.equal(memory.recent(10).length, 1);
  assert.doesNotMatch(JSON.stringify(preview), /Jordan|agent|example/);
  const commit = { ...config, commit: true };
  await importText(text, commit);
  assert.equal(memory.recent(10).length, 2);
  assert.equal((await importText(text, commit)).duplicates, 1);
  assert.equal(memory.claim(), undefined);
  assert.equal(sources.find('https://example.org/a'), undefined);
  assert.match(sources.find('https://example.org/a', true)!, /^history /);
  await importText(text, { ...commit, includeOverlaps: true });
  assert.equal(memory.recent(10).length, 3);
});
test('explicitly enabled historical reads become scoped grants only upon commit', async (t) => {
  const { memory, config, sources } = await setup(t, true);
  const text = '22/11/26, 00:03 - Jordan: @agent https://example.org/a';
  await importText(text, config);
  assert.equal(sources.find('https://example.org/a'), undefined);
  await importText(text, { ...config, commit: true });
  assert.equal(memory.claim()?.url, 'https://example.org/a');
  assert.ok(sources.find('https://example.org/a', true));
  assert.equal(memory.claim(), undefined);
});

test('the adapter distinguishes unavailable service, spent capabilities and uncertain delivery', async (t) => {
  let connected = false;
  const { adapter } = await setup(t, false, {
    connected: () => connected,
    prepareReply: async (handle) => {
      if (handle.startsWith('x')) throw new InvalidCapability();
    },
    reply: async (handle) => {
      if (handle.startsWith('s')) throw new AdapterUnavailable();
      throw new AmbiguousSend();
    },
    media: async () => {
      throw new InvalidCapability();
    },
  });
  const client = adapterClient(adapter);
  const handle = 'a'.repeat(32);
  await assert.rejects(client.prepareReply!(handle), { status: 503 });
  connected = true;
  await client.prepareReply!(handle);
  await assert.rejects(client.prepareReply!('x'.repeat(32)), { status: 410 });
  await assert.rejects(client.reply('s'.repeat(32), 'Monday', newTrace()), { status: 503 });
  await assert.rejects(client.reply(handle, 'Monday', newTrace()), { status: 409 });
  await assert.rejects(client.media(handle), { status: 410 });
});

test('a planned message has no route unless the transport offers one, and its links are checked like a reply', async (t) => {
  const plain = await setup(t);
  await assert.rejects(adapterClient(plain.adapter).post!('Standup', newTrace()), { status: 403 });

  const posted: unknown[] = [];
  let connected = true;
  const { adapter } = await setup(t, false, {
    connected: () => connected,
    post: async (text, _trace, quotedId, scheduled) => {
      if (text === 'again') throw new InvalidCapability();
      if (text === 'flood') throw new Throttled();
      posted.push([text, quotedId, scheduled]);
    },
  });
  const client = adapterClient(adapter);
  await client.post!('Standup in ten minutes', newTrace(), 'message-1', true);
  await client.post!('Read https://evil.example/unposted', newTrace());
  assert.deepEqual(posted, [
    ['Standup in ten minutes', 'message-1', true],
    ['I couldn’t verify a link in my answer, so I’ve withheld it.', undefined, undefined],
  ]);
  await assert.rejects(client.post!('again', newTrace()), { status: 410 });
  await assert.rejects(client.post!('flood', newTrace()), { status: 429 });
  await assert.rejects(client.post!(' ', newTrace()), { status: 400 });
  connected = false;
  await assert.rejects(client.post!('Standup', newTrace()), { status: 503 });
  assert.equal(posted.length, 2);
});

test('media above the limit fails for good, whichever side notices', async (t) => {
  const bytes = Buffer.alloc(1024 * 1024 + 1);
  const { adapter } = await setup(t, false, {
    media: async (handle) => {
      if (handle.startsWith('l')) throw new TooLarge();
      return bytes;
    },
  });
  const client = adapterClient(adapter, mediaLimit('1'));
  await assert.rejects(client.media('l'.repeat(32)), { status: 413 });
  await assert.rejects(client.media('a'.repeat(32)), { status: 413 });
  assert.equal((await adapterClient(adapter).media('a'.repeat(32))).length, bytes.length);
  assert.equal(mediaLimit(''), 32 * 1024 * 1024);
  for (const setting of ['0', '57', '1.5', 'many']) assert.throws(() => mediaLimit(setting));
});

test('a reaction has a route where the transport offers one, and the caller never hears of a failure', async (t) => {
  const plain = await setup(t);
  await adapterClient(plain.adapter).react!('a'.repeat(32), true);

  const seen: unknown[] = [];
  const { adapter } = await setup(t, false, {
    react: async (handle, on) => {
      seen.push([handle, on]);
    },
  });
  const client = adapterClient(adapter);
  await client.react!('a'.repeat(32), true);
  await client.react!('a'.repeat(32), false);
  await client.react!('not a handle', true);
  assert.deepEqual(seen, [
    ['a'.repeat(32), true],
    ['a'.repeat(32), false],
  ]);
  await assert.rejects(callLocal(adapter, '/v1/react', { handle: 'a'.repeat(32) }), {
    status: 400,
  });
});

test('a reply may be as long as the shared limit allows and no longer', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'long-'));
  const gate = { token: 'g'.repeat(32), socketPath: join(dir, 'gate') };
  const adapter = { token: 'a'.repeat(32), socketPath: join(dir, 'adapter') };
  const sent: number[] = [];
  const checker = rpcServer({ '/v1/check-reply': { token: gate.token, run: () => null } });
  const reply = async (_: string, text: string) => {
    sent.push(text.length);
  };
  const sender = adapterServer({ media: async () => Buffer.alloc(0), reply }, adapter.token, gate);
  t.after(() => {
    sender.close();
    checker.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await listenLocal(checker, gate.socketPath);
  await listenLocal(sender, adapter.socketPath);
  const client = adapterClient(adapter);
  await client.reply('a'.repeat(32), 'x'.repeat(maxOutgoing), newTrace());
  await assert.rejects(client.reply('a'.repeat(32), 'x'.repeat(maxOutgoing + 1), newTrace()), {
    status: 400,
  });
  assert.deepEqual(sent, [maxOutgoing]);
});

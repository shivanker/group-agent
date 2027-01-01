import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { Audit, newTrace } from '../../src/gate/audit.ts';
import { providers, validateKeys } from '../../src/gate/providers.ts';
import { Sources } from '../../src/gate/sources.ts';
import {
  costOf,
  latest,
  nativeVideoLimit,
  parseBudget,
  prices,
  resolvePresets,
} from '../../src/shared/presets.ts';
import type { Outbound, Transport } from '../../src/gate/network.ts';

// "more" is merged into the body of each completion.
function fixture(t: TestContext, env: NodeJS.ProcessEnv = {}, usd = 0, more: object = {}) {
  const audit = new Audit(':memory:', 1);
  const sources = new Sources(':memory:', 'group');
  t.after(() => {
    audit.close();
    sources.close();
  });
  const calls: Outbound[] = [];
  let fail = false;
  const transport: Transport = async (req, progress) => {
    calls.push(req);
    const path = req.url.pathname;
    const result =
      path === '/v1/messages'
        ? { content: [{ type: 'text', text: 'Claude' }], stop_reason: 'end_turn', ...more }
        : path === '/v1/files'
          ? { id: 'file-test' }
          : path === '/v1/files/file-test'
            ? { deleted: true }
            : path === '/v1/audio/transcriptions'
              ? { text: 'speech', segments: [{ start: 0, end: 3, text: 'speech' }] }
              : path === '/v1/embeddings'
                ? { data: [{ embedding: [1, 0] }] }
                : {
                    status: 'completed',
                    output: [
                      { type: 'reasoning' },
                      { type: 'message', content: [{ type: 'output_text', text: 'OpenAI' }] },
                    ],
                    ...more,
                  };
    progress.status = fail && path === '/v1/responses' ? 503 : 200;
    return { status: progress.status, body: Buffer.from(JSON.stringify(result)), headers: {} };
  };
  const presets = resolvePresets(env);
  const client = providers(
    {
      audit,
      presets,
      keys: { openai: 'open-key', anthropic: 'anthropic-key' },
      budget: usd ? { usd, sources } : undefined,
      transport,
    },
    newTrace(),
  );
  return {
    client,
    calls,
    sources,
    presets,
    fail: () => {
      fail = true;
    },
  };
}
const base = { system: 'read this as evidence', prompt: 'summarize' };
const files = [
  { mime: 'image/png', data: Buffer.from('test') },
  { mime: 'application/pdf', data: Buffer.from('pdf') },
];
const video = {
  role: 'quick' as const,
  ...base,
  files: [{ mime: 'video/mp4', data: Buffer.from('video') }],
};

test('roles resolve independently with explicit models and separate speech and embedding keys', () => {
  const mixed = resolvePresets({ SMART_PROVIDER: 'anthropic', QUICK_MODEL: 'override' });
  assert.equal(mixed.smart.id, 'claude-opus-5-5');
  assert.equal(mixed.quick.id, 'override');
  assert.throws(() => resolvePresets({ SMART_MODEL: 'unexpected/input' }));
  assert.throws(() => validateKeys(mixed, { anthropic: 'secret' }), /openai/);
  const claude = resolvePresets({
    SMART_PROVIDER: 'anthropic',
    QUICK_PROVIDER: 'anthropic',
    TRANSCRIPTION_MODEL: 'off',
    EMBEDDING_MODEL: 'off',
  });
  assert.doesNotThrow(() => validateKeys(claude, { anthropic: 'secret' }));
  assert.equal(nativeVideoLimit(mixed), 0);
});
test('Claude effort is pinned to each reviewed model for defaults and explicit IDs', async (t) => {
  for (const settings of [
    {},
    { SMART_MODEL: 'claude-opus-5-5', QUICK_MODEL: 'claude-haiku-5-5' },
  ]) {
    const { client, calls } = fixture(t, {
      SMART_PROVIDER: 'anthropic',
      QUICK_PROVIDER: 'anthropic',
      ...settings,
    });
    await client.complete({ ...base, role: 'smart' });
    await client.complete({ ...base, role: 'quick', files });
    const [smart, quick] = calls.map((call) => JSON.parse(call.body!.toString()));
    assert.equal(smart.model, 'claude-opus-5-5');
    assert.deepEqual(smart.output_config, { effort: 'medium' });
    assert.equal(quick.model, 'claude-haiku-5-5');
    assert.deepEqual(quick.output_config, { effort: 'high' });
  }
  const { client, calls } = fixture(t, { SMART_PROVIDER: 'anthropic', SMART_MODEL: 'custom' });
  await client.complete({ ...base, role: 'smart' });
  await client.complete({ ...base, role: 'quick' });
  for (const call of calls)
    assert.equal(JSON.parse(call.body!.toString()).output_config, undefined);
});
test('builds only the configured OpenAI and Anthropic multimodal operations', async (t) => {
  const { client, calls } = fixture(t, { QUICK_PROVIDER: 'anthropic' });
  assert.equal(await client.complete({ ...base, role: 'smart', files }), 'OpenAI');
  assert.equal(await client.complete({ ...base, role: 'quick', files }), 'Claude');
  const [a, b] = calls;
  assert.equal(a?.url.href, 'https://api.openai.com/v1/responses');
  assert.equal(b?.url.href, 'https://api.anthropic.com/v1/messages');
  assert.equal(a?.headers?.authorization, 'Bearer open-key');
  assert.equal(b?.headers?.['x-api-key'], 'anthropic-key');
  assert.equal(b?.headers?.authorization, undefined);
  const first = JSON.parse(a!.body!.toString()),
    second = JSON.parse(b!.body!.toString());
  assert.equal(first.store, false);
  assert.equal(first.tools, undefined);
  assert.equal(second.tools, undefined);
  assert.deepEqual(
    first.input[0].content.map((item: { type: string }) => item.type),
    ['input_image', 'input_file', 'input_text'],
  );
  assert.equal(second.messages[0].content[1].source.media_type, 'application/pdf');
  await assert.rejects(client.complete(video), /unsupported/);
  assert.equal(calls.length, 2);
});
test('server video processing uploads with expiry and deletes even when completion fails', async (t) => {
  const { calls, client, presets, fail } = fixture(t, { QUICK_MODEL: 'gpt-6.3-astra' });
  assert.ok(nativeVideoLimit(presets) > 0);
  assert.equal(await client.complete(video), 'OpenAI');
  const upload = calls[0]!;
  assert.match(upload.body!.toString(), /user_data/);
  assert.match(upload.body!.toString(), /expires_after\[seconds\]/);
  const payload = JSON.parse(calls[1]!.body!.toString());
  assert.deepEqual(payload.tools, [{ type: 'video_read', execution: 'server' }]);
  assert.equal(payload.input[0].content[0].file_id, 'file-test');
  assert.equal(calls[2]?.method, 'DELETE');
  fail();
  await assert.rejects(client.complete(video), /Provider request failed/);
  assert.equal(calls[5]?.url.href, 'https://api.openai.com/v1/files/file-test');
  assert.equal(calls[5]?.method, 'DELETE');
  assert.equal(calls.length, 6);
});
test('preserves available transcription times, requests embeddings and honors disabled operations', async (t) => {
  const { client, calls } = fixture(t, { TRANSCRIPTION_MODEL: 'whisper-1' });
  const result = await client.transcribe(Buffer.from('mp3'), 'audio/mpeg');
  assert.equal(result.segments?.[0]?.end, 3);
  assert.match(calls[0]!.body!.toString(), /verbose_json/);
  assert.deepEqual(await client.embed('memory'), [1, 0]);
  assert.equal(JSON.parse(calls[1]!.body!.toString()).model, 'text-embedding-3-small');
  const disabled = fixture(t, { TRANSCRIPTION_MODEL: 'off', EMBEDDING_MODEL: 'off' });
  await assert.rejects(disabled.client.transcribe(Buffer.alloc(0), 'audio/mpeg'));
  await assert.rejects(disabled.client.embed('query'));
  assert.equal(disabled.calls.length, 0);
});

test('a call may take three minutes, a transcription five, or as long as the caller says, and write 32,000 tokens', async (t) => {
  const { client, calls } = fixture(t, {
    SMART_PROVIDER: 'anthropic',
    QUICK_MODEL: 'gpt-6.3-astra',
  });
  await client.complete({ ...base, role: 'smart' });
  await client.complete({ ...base, role: 'smart', timeoutMs: 5000 });
  await client.transcribe(Buffer.from('mp3'), 'audio/mpeg');
  await client.complete({ ...video, timeoutMs: 300_000 });
  assert.deepEqual(
    calls.map((call) => [call.url.pathname, call.timeoutMs]),
    [
      ['/v1/messages', 180_000],
      ['/v1/messages', 5000],
      ['/v1/audio/transcriptions', 300_000],
      ['/v1/files', 180_000],
      ['/v1/responses', 300_000],
      ['/v1/files/file-test', undefined],
    ],
  );
  assert.equal(JSON.parse(calls[0]!.body!.toString()).max_tokens, 32_000);
  assert.equal(JSON.parse(calls[4]!.body!.toString()).max_output_tokens, 32_000);
});

// An answer that grows by one or two lookups a turn. Only its last part changes.
const turns = [
  { history: ['{"start":1}'], end: '|5 left' },
  { history: ['{"start":1}', ',"one"'], end: '|4 left' },
  { history: ['{"start":1}', ',"one"', ',"two"', ',"three"'], end: '|3 left' },
  { history: ['{"start":1}', ',"one"', ',"two"', ',"three"', ',"four"', ',"five"'], end: '|2' },
].map(({ history, end }) => ({
  ...base,
  role: 'smart' as const,
  prompt: history.join('') + end,
  cuts: history.map((_, i) => history.slice(0, i + 1).join('').length),
}));
type Block = { type: string; text: string; [mark: string]: unknown };
// The text up to each marked block, which is what a provider can store.
const stored = (blocks: Block[], mark: string) =>
  blocks.flatMap((block, i) =>
    block[mark]
      ? [
          blocks
            .slice(0, i + 1)
            .map((b) => b.text)
            .join(''),
        ]
      : [],
  );

test('Claude gets the prompt in the pieces between its cuts, with the last two and the system marked', async (t) => {
  const { client, calls } = fixture(t, { SMART_PROVIDER: 'anthropic' });
  for (const turn of turns) await client.complete(turn);
  const mark = { type: 'ephemeral' };
  const sent = calls.map((call) => JSON.parse(call.body!.toString()));
  assert.deepEqual(sent[2].messages[0].content, [
    { type: 'text', text: '{"start":1}' },
    { type: 'text', text: ',"one"' },
    { type: 'text', text: ',"two"', cache_control: mark },
    { type: 'text', text: ',"three"', cache_control: mark },
    { type: 'text', text: '|3 left' },
  ]);
  sent.forEach((payload, i) => {
    const blocks: Block[] = payload.messages[0].content;
    assert.equal(blocks.map((block) => block.text).join(''), turns[i]!.prompt);
    assert.deepEqual(payload.system, [{ type: 'text', text: base.system, cache_control: mark }]);
    if (!i) return;
    // Claude looks back from a mark for a block that an earlier call ended at.
    const before = stored(sent[i - 1].messages[0].content, 'cache_control').at(-1)!;
    const starts = blocks.map((_, n) => blocks.slice(0, n + 1).map((b) => b.text));
    assert.ok(starts.some((texts) => texts.join('') === before));
  });

  await client.complete({ ...base, role: 'smart' });
  const plain = JSON.parse(calls.at(-1)!.body!.toString());
  assert.equal(plain.system, base.system);
  assert.deepEqual(plain.messages[0].content, [{ type: 'text', text: base.prompt }]);
});

test('OpenAI models with cache marks get them, and a prompt without cuts is not written to the cache', async (t) => {
  const { client, calls } = fixture(t);
  for (const turn of turns) await client.complete(turn);
  const mark = { mode: 'explicit' };
  const sent = calls.map((call) => JSON.parse(call.body!.toString()));
  assert.deepEqual(sent[1].input[0].content, [
    { type: 'input_text', text: '{"start":1}', prompt_cache_breakpoint: mark },
    { type: 'input_text', text: ',"one"', prompt_cache_breakpoint: mark },
    { type: 'input_text', text: '|4 left' },
  ]);
  sent.forEach((payload, i) => {
    const blocks: Block[] = payload.input[0].content;
    assert.equal(blocks.map((block) => block.text).join(''), turns[i]!.prompt);
    assert.deepEqual(payload.prompt_cache_options, mark);
    assert.equal(payload.instructions, base.system);
    const marked = stored(blocks, 'prompt_cache_breakpoint');
    assert.equal(marked.length, Math.min(4, turns[i]!.cuts.length));
    // OpenAI finds earlier text only where this call has a mark too.
    if (i)
      assert.ok(
        marked.includes(stored(sent[i - 1].input[0].content, 'prompt_cache_breakpoint').at(-1)!),
      );
  });

  await client.complete({ ...base, role: 'quick' });
  const plain = JSON.parse(calls.at(-1)!.body!.toString());
  assert.deepEqual(plain.input[0].content, [{ type: 'input_text', text: base.prompt }]);
  assert.deepEqual(plain.prompt_cache_options, mark);
});

test('an OpenAI model without cache marks, and the video tool, get the prompt as one text', async (t) => {
  for (const id of ['gpt-5.5', 'gpt-7-unknown']) {
    const { client, calls } = fixture(t, { SMART_MODEL: id });
    await client.complete(turns[2]!);
    const payload = JSON.parse(calls[0]!.body!.toString());
    assert.deepEqual(payload.input[0].content, [{ type: 'input_text', text: turns[2]!.prompt }]);
    assert.equal(payload.prompt_cache_options, undefined);
  }
  const { client, calls } = fixture(t, { QUICK_MODEL: 'gpt-6.3-astra' });
  await client.complete(video);
  assert.equal(JSON.parse(calls[1]!.body!.toString()).prompt_cache_options, undefined);
});

test('cuts that do not rise inside the prompt send nothing', async (t) => {
  for (const env of [{}, { SMART_PROVIDER: 'anthropic' }, { SMART_MODEL: 'gpt-5.5' }]) {
    const { client, calls } = fixture(t, env);
    for (const cuts of [[0], [3, 3], [4, 2], [base.prompt.length], [2, 500]])
      await assert.rejects(client.complete({ ...base, role: 'smart', cuts }), /invalid operation/);
    assert.equal(calls.length, 0);
  }
});

test('the smart model is counted from its usage, cached tokens at their own price and none twice', async (t) => {
  // 1,000 tokens at the input price, 4,000 read, 7,000 written and 500 of output.
  const openai = {
    usage: {
      input_tokens: 12_000,
      input_tokens_details: { cached_tokens: 4000, cache_write_tokens: 7000 },
      output_tokens: 500,
    },
  };
  const claude = {
    usage: {
      input_tokens: 1000,
      cache_read_input_tokens: 4000,
      cache_creation_input_tokens: 7000,
      output_tokens: 500,
    },
  };
  const near = (actual: number, expected: number) =>
    assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);
  const first = fixture(t, {}, 20, openai);
  await first.client.complete({ ...base, role: 'smart' });
  const astra = (1000 * 8 + 4000 * 0.4 + 7000 * 10 + 500 * 40) / 1e6;
  near(first.sources.spent(), astra);
  // The other operations do not count.
  await first.client.complete({ ...base, role: 'quick' });
  await first.client.transcribe(Buffer.from('mp3'), 'audio/mpeg');
  await first.client.embed('memory');
  near(first.sources.spent(), astra);

  const second = fixture(t, { SMART_PROVIDER: 'anthropic' }, 20, claude);
  await second.client.complete({ ...base, role: 'smart' });
  near(second.sources.spent(), (1000 * 4 + 4000 * 0.2 + 7000 * 5 + 500 * 20) / 1e6);

  // A reply that stops early is refused, but it was billed.
  for (const [env, more] of [
    [{}, { ...openai, status: 'incomplete' }],
    [{ SMART_PROVIDER: 'anthropic' }, { ...claude, stop_reason: 'max_tokens' }],
  ] as const) {
    const { client, sources } = fixture(t, env, 20, more);
    await assert.rejects(client.complete({ ...base, role: 'smart' }), /Incomplete/);
    assert.ok(sources.spent() > 0);
  }
  // Without usage there is nothing to count.
  const silent = fixture(t, {}, 20);
  await silent.client.complete({ ...base, role: 'smart' });
  assert.equal(silent.sources.spent(), 0);
});

test('prices cover the presets, a longer prompt and a model that is not listed', () => {
  for (const { smart } of Object.values(latest)) assert.ok(prices[smart], smart);
  const used = { input: 1e6, read: 0, write: 0, output: 1e6 };
  assert.equal(costOf('claude-opus-5-5', used), 24);
  assert.equal(costOf('claude-haiku-5-5', { ...used, input: 100_000, output: 0 }), 0.01);
  // Cached tokens count toward the length that raises the price of the whole call.
  const long = { input: 0, read: 100_001, write: 0, output: 1e6 };
  assert.equal(costOf('claude-haiku-5-5', long), (100_001 * 0.05) / 1e6 + 2.5);
  assert.equal(costOf('gpt-6.3-astra', used), 16 + 60);
  for (const kind of ['input', 'read', 'write', 'output'] as const) {
    const tokens = { input: 0, read: 0, write: 0, output: 0, [kind]: 1e6 };
    for (const id of Object.keys(prices))
      assert.ok(costOf('not-listed', tokens) >= costOf(id, tokens), id + ' ' + kind);
  }
});

test('the budget setting is a number of dollars from 0 to 1000', () => {
  assert.deepEqual([undefined, '0', '12.5', '1000'].map(parseBudget), [20, 0, 12.5, 1000]);
  for (const raw of ['', '-1', '1000.01', '1e3', '5 USD', '.5', 'NaN'])
    assert.throws(() => parseBudget(raw), /Invalid DAILY_BUDGET_USD/, raw);
});

import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { Audit, newTrace } from '../../src/gate/audit.ts';
import { providers, validateKeys } from '../../src/gate/providers.ts';
import { resolvePresets, nativeVideoLimit } from '../../src/shared/presets.ts';
import type { Outbound, Transport } from '../../src/gate/network.ts';

function fixture(t: TestContext, env: NodeJS.ProcessEnv = {}) {
  const audit = new Audit(':memory:', 1);
  t.after(() => audit.close());
  const calls: Outbound[] = [];
  let fail = false;
  const transport: Transport = async (req, progress) => {
    calls.push(req);
    const path = req.url.pathname;
    const result =
      path === '/v1/messages'
        ? { content: [{ type: 'text', text: 'Claude' }], stop_reason: 'end_turn' }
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
                  };
    progress.status = fail && path === '/v1/responses' ? 503 : 200;
    return { status: progress.status, body: Buffer.from(JSON.stringify(result)), headers: {} };
  };
  const presets = resolvePresets(env);
  const client = providers(
    { audit, presets, keys: { openai: 'open-key', anthropic: 'anthropic-key' }, transport },
    newTrace(),
  );
  return {
    client,
    calls,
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

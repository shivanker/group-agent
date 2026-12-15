import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MediaError } from '../../src/core/media/errors.ts';
import { formatTimestamp, formatTranscript, truncate } from '../../src/core/media/text.ts';
import { runTool } from '../../src/core/media/tools.ts';

const node = process.execPath;

async function rejectsWith(promise: Promise<unknown>, code: string) {
  await assert.rejects(
    promise,
    (error: unknown) => error instanceof MediaError && error.code === code,
  );
}

test('a tool that runs too long is killed', async () => {
  const started = performance.now();
  const forever = ['-e', 'setInterval(() => {}, 1000)'];
  await rejectsWith(runTool(node, forever, { timeoutMs: 200, maxOutputBytes: 1024 }), 'timeout');
  assert.ok(performance.now() - started < 5000);
});

test('a tool that writes too much is killed', async () => {
  const flood = ['-e', 'for (;;) process.stdout.write("x".repeat(65536))'];
  const options = { timeoutMs: 10_000, maxOutputBytes: 100_000 };
  await rejectsWith(runTool(node, flood, options), 'output_too_large');
});

test('a failing or missing tool gives a safe error', async () => {
  const options = { timeoutMs: 10_000, maxOutputBytes: 1024 };
  const fail = ['-e', 'console.error("/secret/path"); process.exit(3)'];
  await assert.rejects(runTool(node, fail, options), (error: unknown) => {
    assert.ok(error instanceof MediaError);
    assert.equal(error.code, 'tool_failed');
    assert.ok(!error.message.includes('/secret/path'));
    return true;
  });
  await rejectsWith(runTool('group-agent-no-such-tool', [], options), 'tool_missing');
});

test('arguments are never interpreted by a shell', async () => {
  const echo = ['-e', 'process.stdout.write(process.argv[1])', '$(touch /nonexistent); `x`'];
  const out = await runTool(node, echo, { timeoutMs: 10_000, maxOutputBytes: 1024 });
  assert.equal(out.toString(), '$(touch /nonexistent); `x`');
});

test('the tool gets a minimal environment', async () => {
  process.env.GROUP_AGENT_TEST_SECRET = 'leak';
  try {
    const env = ['-e', 'process.stdout.write(Object.keys(process.env).sort().join(","))'];
    const out = await runTool(node, env, { timeoutMs: 10_000, maxOutputBytes: 1024 });
    assert.equal(out.toString(), 'LC_ALL,PATH');
  } finally {
    delete process.env.GROUP_AGENT_TEST_SECRET;
  }
});

test('timestamps, transcripts and truncation', () => {
  assert.equal(formatTimestamp(0), '0:00');
  assert.equal(formatTimestamp(61.9), '1:01');
  assert.equal(formatTimestamp(3725), '1:02:05');
  assert.equal(formatTimestamp(Number.NaN), '0:00');

  const transcript = {
    text: 'ignored',
    segments: [
      { start: 0, end: 1, text: 'one\ntwo' },
      { start: Number.NaN, end: 2, text: 'bad' },
      { start: 2, end: 3, text: '   ' },
      { start: 65, end: 66, text: 'three' },
    ],
  };
  assert.equal(formatTranscript(transcript, 1000), '[0:00] one two\n[1:05] three');

  const emoji = 'ab😀cd';
  const cut = truncate(emoji.repeat(10), 16);
  assert.ok(cut.length <= 16);
  assert.ok(cut.endsWith('[truncated]'));
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(cut));
});

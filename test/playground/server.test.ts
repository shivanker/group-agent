import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { temporaryIndex } from '../../src/playground/demo.ts';
import { createPlayground } from '../../src/playground/server.ts';
import { resolvePresets } from '../../src/shared/presets.ts';
import type { Options } from '../../src/playground/draft.ts';

async function setup(t: TestContext, live?: Options['live'], viewerOrigin?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'preview-'));
  const reader = temporaryIndex(dir, 'sample');
  const server = createPlayground(
    { reader, group: 'sample', viewerPort: 4663, live },
    0,
    undefined,
    viewerOrigin,
  );
  t.after(() => {
    server.close();
    reader.close();
    rmSync(dir, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = 'http://127.0.0.1:' + address.port;
  const post = (path: string, body: FormData | string, headers: Record<string, string> = {}) =>
    fetch(base + '/api/' + path, {
      method: 'POST',
      body,
      headers: {
        origin: base,
        ...(typeof body === 'string' && { 'content-type': 'application/json' }),
        ...headers,
      },
    });
  return { reader, base, post, bytes: () => readFileSync(join(dir, 'memory.sqlite')) };
}

function form(question = 'When is the release?', model = 'smart') {
  const data = new FormData();
  data.append('question', question);
  data.append('model', model);
  return data;
}

test('a retry, quote or standing instruction is never ingested and the trace reflects actual tools', async (t) => {
  const { base, reader, post, bytes } = await setup(t);
  const initial = bytes();
  const page = await fetch(base);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.match(page.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
  const result = (await (await post('draft', form())).json()) as {
    answer: string;
    calls: { name: string }[];
    citations: string[];
    cost: string;
  };
  assert.match(result.answer, /Monday/);
  assert.match(result.citations[0]!, /confirmed for Monday/);
  assert.match(result.cost, /\$0\.00/);
  assert.deepEqual(
    result.calls.map((c) => c.name),
    ['Answer', 'search_group', 'Answer'],
  );
  const retry = (await (await post('draft', form(undefined, 'quick'))).json()) as typeof result;
  assert.notEqual(retry.answer, result.answer);
  const messages = (await (await post('messages', JSON.stringify({ query: 'snacks' }))).json()) as {
    messages: { key: string; text: string }[];
  };
  const quote = messages.messages[0]!;
  assert.match(quote.text, /snacks/);
  const question = form('remember this: new private instruction');
  question.append('quote', quote.key);
  const quoted = await (await post('draft', question)).text();
  assert.match(quoted, /The quoted message/);
  assert.match(quoted, /"source":"quoted"/);
  assert.doesNotMatch(
    quoted,
    /senderId|messageId|eventId|replyHandle|groupId|new private instruction".*source":"recent/,
  );
  assert.deepEqual(reader.notes(), []);
  assert.deepEqual(bytes(), initial);
});

test('private context and provider calls require distinct opt-ins and a configured role', async (t) => {
  const key = '1'.repeat(32);
  const calls: string[] = [];
  const { base, post } = await setup(t, {
    key,
    presets: resolvePresets({}),
    models: () => ({
      async complete({ role, prompt }) {
        const { question, history, webSearch, pages } = JSON.parse(prompt);
        calls.push(role);
        assert.equal(webSearch, false);
        assert.equal(pages, false);
        if (question === 'fail') throw new Error('CANARY');
        return JSON.stringify(
          history.length ? { action: 'answer', text: 'preview' } : { action: 'search_web' },
        );
      },
      async embed() {
        throw new Error('unexpected');
      },
      async transcribe() {
        throw new Error('unexpected');
      },
    }),
  });
  const headers = { 'x-playground-key': key };
  const query = JSON.stringify({ query: '' });
  assert.equal((await post('messages', query)).status, 401);
  assert.equal((await post('messages', query, headers)).status, 200);
  assert.equal((await post('draft', form(), headers)).status, 403);
  const body = form('test', 'quick');
  body.append('consent', 'yes');
  assert.equal((await post('draft', body)).status, 401);
  assert.equal(
    (await post('draft', body, { ...headers, origin: 'http://localhost:4666' })).status,
    403,
  );
  assert.equal((await fetch(base + '/api/draft', { method: 'POST', body, headers })).status, 403);
  assert.equal((await post('send', body, headers)).status, 404);
  for (const [name, value] of [
    ['model', 'other'],
    ['quote', 'a'.repeat(32)],
    ['replyHandle', 'a'.repeat(32)],
    ['question', ' '],
  ] as const) {
    const invalid = form();
    invalid.append('consent', 'yes');
    invalid.set(name, value);
    assert.equal((await post('draft', invalid, headers)).status, 400);
  }
  assert.deepEqual(calls, []);
  const answer = (await (await post('draft', body, headers)).json()) as {
    cost: string;
    answer: string;
  };
  assert.equal(answer.cost, 'Unavailable');
  assert.equal(answer.answer, 'preview');
  assert.deepEqual(calls, ['quick', 'quick']);
  body.set('question', 'fail');
  const failure = await post('draft', body, headers);
  assert.equal(failure.status, 502);
  assert.doesNotMatch(await failure.text(), /CANARY/);
});

test('malformed, duplicate and excessive uploads fail without echoing input', async (t) => {
  const { post } = await setup(t);
  const data = form();
  data.append('files', new Blob(['CANARY'], { type: 'image/png' }), 'CANARY.png');
  const res = await post('draft', data);
  assert.equal(res.status, 400);
  assert.doesNotMatch(await res.text(), /CANARY/);
  for (let n = 0; n < 4; n++) data.append('files', new Blob(['invalid']), 'bad');
  assert.equal((await post('draft', data)).status, 413);
  const duplicates = form();
  duplicates.append('model', 'smart');
  assert.equal((await post('draft', duplicates)).status, 400);
});

test('only the opt-in offline demo accepts the exact Serve host and POST origin', async (t) => {
  const viewer = 'https://box.test.ts.net:4663';
  const host = 'box.test.ts.net:4665';
  const origin = 'https://' + host;
  const { base, reader } = await setup(t, undefined, viewer);
  const local = await setup(t);
  function post(url: string, host: string, origin: string) {
    return new Promise((resolve, reject) => {
      request(
        url + '/api/messages',
        { method: 'POST', headers: { host, origin, 'content-type': 'application/json' } },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      )
        .on('error', reject)
        .end('{"query":""}');
    });
  }
  assert.equal(await post(base, host, origin), 200);
  assert.equal(await post(local.base, host, origin), 403);
  assert.equal(await post(base, host, viewer), 403);
  assert.equal(await post(base, host, base), 403);
  assert.equal(await post(base, 'other.test.ts.net:4665', 'https://other.test.ts.net:4665'), 403);
  assert.throws(
    () =>
      createPlayground(
        {
          reader,
          group: 'sample',
          viewerPort: 4663,
          live: {
            key: 'a'.repeat(32),
            presets: resolvePresets({}),
            models: () => {
              throw new Error('unexpected');
            },
          },
        },
        4666,
        undefined,
        viewer,
      ),
    /distinct demo/,
  );
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redactKnown, removed, screen, suspicious, withheld } from '../../src/core/redact.ts';
import { RpcError } from '../../src/shared/rpc.ts';

// Synthetic values only. None of these is a real credential.
function model(...replies: (string | Error)[]) {
  const prompts: string[] = [];
  return {
    prompts,
    complete: async ({ prompt, role }: { prompt: string; role: string }) => {
      assert.equal(role, 'quick');
      prompts.push(prompt);
      const next = replies.shift();
      if (next === undefined) throw new Error('Unexpected model call');
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

test('well-known key formats are removed without a model call', async () => {
  const key = 'sk-' + 'a1B2'.repeat(8);
  assert.equal(redactKnown(`use ${key} today`), `use ${removed} today`);
  assert.equal(
    redactKnown('-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\nafter'),
    removed + '\nafter',
  );
  assert.equal(redactKnown('AKIA' + 'A'.repeat(16)), removed);
});

test('ordinary chat is stored unchanged and never sent for screening', async () => {
  const quiet = model();
  for (const text of ['See you Friday', 'The quote is £1200 for 3 rooms', 'Call at 10:30 on 12/11'])
    assert.equal(await screen(text, quiet), text);
  assert.equal(quiet.prompts.length, 0);
  assert.equal(suspicious('the wifi password is on the fridge'), true);
  assert.equal(suspicious('door 4821'), true);
  assert.equal(suspicious('Tr0ub4dor&3xyz'), true);
});

test('the quick model names secrets and only those substrings are replaced', async () => {
  const quick = model('{"secrets":["blue-horse-42","4821"]}');
  const text =
    'Wifi password is blue-horse-42 and the door code is 4821. See https://example.org/a?k=1';
  assert.equal(
    await screen(text, quick),
    `Wifi password is ${removed} and the door code is ${removed}. See https://example.org/a?k=1`,
  );
  // The model sees the usual projection: no raw link.
  assert.doesNotMatch(quick.prompts[0]!, /example\.org/);
  assert.equal(
    await screen('my pin is not something I share', model('{"secrets":[]}')),
    'my pin is not something I share',
  );
});

test('a reply that cannot be applied is retried once, then the text is withheld', async () => {
  const text = 'the login code is 991203';
  assert.equal(
    await screen(text, model('not json', '{"secrets":["991203"]}')),
    `the login code is ${removed}`,
  );
  assert.equal(await screen(text, model('{"secrets":["nine nine"]}', 'still not json')), withheld);
});

test('a gate or provider failure is thrown so the caller retries later', async () => {
  await assert.rejects(screen('the password is hunter2xyz', model(new RpcError(502))), {
    status: 502,
  });
});

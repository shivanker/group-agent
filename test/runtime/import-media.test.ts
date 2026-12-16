import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Evidence } from '../../src/core/evidence.ts';
import { importSpool } from '../../src/core/media/spool.ts';
import { removed } from '../../src/core/redact.ts';
import { coreServer } from '../../src/core/server.ts';
import { runNext } from '../../src/core/worker.ts';
import { importText } from '../../src/runtime/import.ts';
import { callLocal, listenLocal } from '../../src/shared/rpc.ts';
import { fakeGate, features, memoryFor, message } from '../core/fixtures.ts';

// Synthetic export in the iOS layout. U+200E precedes each attachment marker.
const lrm = '‎';
const pdf = Buffer.from('%PDF-1.4 synthetic');
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const disk: Record<string, Buffer> = {
  '00000002-Quote Q-0001.pdf': pdf,
  '00000003-PHOTO-2026-11-10-10-02-00.jpg': jpeg,
  '00000004-notes.txt': Buffer.from('plain'),
};
const chat = [
  '[10/11/26, 10:00:00] Alice Example: The plan is to release on Monday morning',
  `[10/11/26, 10:01:00] Bob: Quote Q-0001.pdf • ${lrm}2 pages ${lrm}<attached: 00000002-Quote Q-0001.pdf>`,
  `[10/11/26, 10:02:00] Bob: ${lrm}<attached: 00000003-PHOTO-2026-11-10-10-02-00.jpg>`,
  `[10/11/26, 10:03:00] Alice Example: keep this ${lrm}<attached: 00000004-notes.txt>`,
  `[10/11/26, 10:04:00] Bob: ${lrm}<attached: 00000005-missing.jpg>`,
  '[10/11/26, 10:05:00] +44 7700 900123: the alarm code is 4821',
].join('\n');

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'import-'));
  const memory = memoryFor(t);
  const spool = importSpool(join(dir, 'spool'));
  const token = 'i'.repeat(32);
  const prompts: string[] = [];
  const gate = fakeGate({
    complete: async ({ system, prompt, files }) => {
      prompts.push(prompt);
      if (system.startsWith('Screen text'))
        return prompt.includes('4821') ? '{"secrets":["4821"]}' : '{"secrets":[]}';
      return files?.[0]?.mime === 'application/pdf' ? 'Quote for a bedroom' : 'A photo of a door';
    },
  });
  const server = coreServer(memory, 'unit-test', 'e'.repeat(32), token, 'm'.repeat(64), undefined, {
    gate: () => gate,
    spool,
  });
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const core = { token, socketPath: join(dir, 'core') };
  await listenLocal(server, core.socketPath);
  const options = {
    groupId: 'unit-test',
    core,
    gate: { token, socketPath: join(dir, 'no-gate') },
    dayFirst: true,
    offsetMinutes: 0,
    includeOverlaps: false,
    names: true,
    files: { size: (name: string) => disk[name]?.length, read: (name: string) => disk[name]! },
  };
  const work = () =>
    runNext({
      memory,
      features,
      gate: () => gate,
      adapter: { media: unexpected, reply: unexpected },
      spool,
    });
  return { memory, spool, dir, core, options, work, prompts };
}
async function unexpected(): Promise<never> {
  throw new Error('Unexpected adapter call');
}

test('an export folder imports media, names and redacted text', async (t) => {
  const { memory, dir, options, work } = await setup(t);
  const preview = await importText(chat, { ...options, commit: false });
  assert.deepEqual(
    [preview.parsed, preview.skipped, preview.selected, preview.media],
    [5, 1, 5, 2],
  );
  assert.match(preview.warnings.at(-1)!, /^2 media files were missing/);
  assert.equal(memory.recent(10).length, 0);
  assert.equal(existsSync(join(dir, 'spool')), false);

  const done = await importText(chat, { ...options, commit: true });
  assert.deepEqual([done.selected, done.media], [5, 2]);
  assert.equal(readdirSync(join(dir, 'spool')).length, 2);
  const stored = memory.recent(10).reverse();
  assert.deepEqual(
    stored.map((item) => [item.name, item.event.text, item.event.attachments.map((a) => a.kind)]),
    [
      ['Alice Example', 'The plan is to release on Monday morning', []],
      ['Bob', 'Quote Q-0001.pdf • 2 pages', ['pdf']],
      ['Bob', '', ['image']],
      ['Alice Example', 'keep this', []],
      // A phone number is not kept as a name. The code never reaches storage.
      [undefined, `the alarm code is ${removed}`, []],
    ],
  );
  assert.doesNotMatch(JSON.stringify(stored), /senderName|4821|7700/);

  while (await work());
  assert.deepEqual(
    memory.recent(10).flatMap((item) => item.derived),
    [
      { text: 'A photo of a door', path: 'image' },
      { text: 'Quote for a bedroom', path: 'pdf' },
    ],
  );
  // Processed media is not kept.
  assert.deepEqual(readdirSync(join(dir, 'spool')), []);
  const job = {
    id: 0,
    kind: 'reply' as const,
    event: stored[0]!.event,
    attempts: 1,
    generation: 0,
  };
  assert.equal(new Evidence(memory, job).add(stored[1]!).sender, 'Bob');
  assert.equal((await importText(chat, { ...options, commit: true })).duplicates, 5);
});

test('a text-only import ignores media and names, and the core refuses loose uploads', async (t) => {
  const { memory, core, options } = await setup(t);
  const { files: _files, names: _names, ...text } = options;
  const done = await importText(chat, { ...text, commit: true });
  assert.deepEqual([done.selected, done.media, done.skipped], [4, 0, 2]);
  assert.ok(memory.recent(10).every((item) => !item.name && !item.event.attachments.length));
  const handle = 'wa-import-' + 'a'.repeat(32) + '-0';
  for (const body of [
    { handle: '../escape', data: 'AAAA' },
    { handle, data: '' },
    { handle: handle + '0', data: 'AAAA' },
  ])
    await assert.rejects(callLocal(core, '/v1/import-media', body), { status: 400 });
  // A message cannot name media that was never uploaded, or another message's upload.
  const event = message(9, 'x', {
    origin: 'import',
    messageId: 'wa-import-' + 'b'.repeat(32),
    eventId: 'wa-import-' + 'b'.repeat(32) + '-message',
    attachments: [
      { handle: 'wa-import-' + 'b'.repeat(32) + '-0', kind: 'pdf', mime: 'application/pdf' },
    ],
  });
  const send = (attachments: typeof event.attachments) =>
    callLocal(core, '/v1/import', {
      events: [{ ...event, attachments }],
      commit: true,
      includeOverlaps: false,
    });
  await assert.rejects(send(event.attachments), { status: 409 });
  await assert.rejects(send([{ ...event.attachments[0]!, handle }]), { status: 403 });
});

test('a message that is also in live history gives the live sender its export name', async (t) => {
  const { memory, core, options } = await setup(t);
  const live = (id: number, text: string, senderId: string, minute: number) =>
    callLocal(
      { ...core, token: 'e'.repeat(32) },
      '/v1/events',
      message(id, text, { senderId, timestamp: Date.UTC(2026, 10, 10, 10, minute) }),
    );
  await live(1, 'The plan is to release on Monday morning', '111@lid', 0);
  await live(2, 'Something only said live', '111@lid', 7);
  await live(3, 'ok', '222@lid', 8);
  await live(4, 'yes', '333@lid', 9);
  // A live adapter can never set a name.
  await assert.rejects(
    callLocal({ ...core, token: 'e'.repeat(32) }, '/v1/events', {
      ...message(5, 'x'),
      senderName: 'Eve',
    }),
    { status: 403 },
  );
  const more = [
    '[10/11/26, 10:08:00] Bob: ok',
    '[10/11/26, 10:09:10] Bob: yes',
    '[10/11/26, 10:09:40] Alice Example: yes',
  ].join('\n');
  const done = await importText(chat + '\n' + more, { ...options, commit: true });
  assert.deepEqual([done.possibleOverlaps, done.namesLinked], [4, 2]);
  assert.equal(memory.get('message-2')!.name, 'Alice Example');
  assert.equal(memory.get('message-3')!.name, 'Bob');
  // Two people wrote the same text in that minute, so it names nobody.
  assert.equal(memory.get('message-4')!.name, undefined);
});

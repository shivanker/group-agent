import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseCommand } from '../../scripts/ops/args.ts';
import { intakeRows } from '../../scripts/ops/playground.ts';
import { openState, messages } from '../../src/transport/queue.ts';
import { event } from '../memory/fixtures.ts';

test('live drafts require explicit consent and cannot be enabled with a demo flag', () => {
  for (const input of [
    'playground',
    'playground --intake',
    '--demo playground --allow-providers',
    'start --allow-providers',
  ])
    assert.throws(() => parseCommand(input.split(' ')));
  assert.equal(parseCommand(['playground', '--allow-providers', '--intake'])?.values.intake, true);
});
test('intake preview only reads current history, strips capabilities, and never acknowledges pending deliveries', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'preview-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const group = '123456@g.us';
  const sender = '123456789@s.whatsapp.net';
  const db = openState(dir, group, 'gowa');
  const queue = messages(db, group);
  const input = event(1, { groupId: group, senderId: sender, origin: 'history', text: 'obsolete' });
  for (const item of [
    input,
    { ...input, kind: 'edit' as const, text: 'revised', eventId: 'e2' },
    { ...input, messageId: 'm2', eventId: 'e3', text: 'removed' },
    { ...input, messageId: 'm2', eventId: 'e4', kind: 'delete' as const, text: '' },
  ])
    assert(queue.accept({ event: item, participant: sender }));
  db.close();
  const path = join(dir, 'gowa/state.sqlite');
  const bytes = readFileSync(path);
  assert.throws(() => intakeRows(path, 'other'));
  const rows = intakeRows(path, group);
  assert.deepEqual(
    rows.map((x) => x.text),
    ['revised'],
  );
  assert.doesNotMatch(JSON.stringify(rows), /whatsapp|@g\.us|eventId|messageId|handle|123456789/);
  assert.deepEqual(readFileSync(path), bytes);
});

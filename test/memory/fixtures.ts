import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { Attachment, ChatEvent } from '../../src/shared/event.ts';
import { Memory } from '../../src/core/memory/index.ts';

export const pdf: Attachment = { kind: 'pdf', mime: 'application/pdf', handle: 'p'.repeat(24) };
export const tag = { replyHandle: 'r'.repeat(24), mentionsSelf: true, mentions: ['bot'] };

export function event(n: number, extra: Partial<ChatEvent> = {}): ChatEvent {
  return {
    eventId: 'e' + n,
    messageId: 'm' + n,
    timestamp: n * 1000,
    senderId: 'alex',
    groupId: 'group',
    kind: 'message',
    origin: 'live',
    fromMe: false,
    forwarded: false,
    text: '',
    mentions: [],
    mentionsSelf: false,
    attachments: [],
    ...extra,
  };
}

export function fixture(
  t: TestContext,
  settings: Partial<ConstructorParameters<typeof Memory>[0]> = {},
) {
  const dataDir = mkdtempSync(join(tmpdir(), 'group-agent-'));
  const options = {
    dataDir,
    groupId: 'group',
    embeddings: false,
    fetchImportedLinks: false,
    ...settings,
  };
  let db: Memory | undefined;
  const close = () => {
    db?.close();
    db = undefined;
  };
  t.after(() => {
    close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const open = () => {
    close();
    return (db = new Memory(options));
  };
  return { options, open, close, db: open() };
}

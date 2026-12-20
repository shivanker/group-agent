import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { TestContext } from 'node:test';
import type { ChatEvent } from '../../src/shared/event.ts';
import type { Gateway } from '../../src/shared/gateway.ts';
import { Memory } from '../../src/core/memory/index.ts';

export const features = { webSearch: true, pages: true, embeddings: false, nativeVideoMaxBytes: 0 };

export function message(id: number, text: string, fields: Partial<ChatEvent> = {}): ChatEvent {
  return {
    groupId: 'unit-test',
    eventId: 'event-' + id,
    messageId: 'message-' + id,
    senderId: '9999@lid',
    timestamp: Date.UTC(2026, 10, 22, 0, id),
    kind: 'message',
    origin: 'live',
    fromMe: false,
    forwarded: false,
    mentions: [],
    mentionsSelf: false,
    attachments: [],
    text,
    ...fields,
  };
}
export function question(id: number, text: string, fields: Partial<ChatEvent> = {}) {
  return message(id, text, {
    mentions: ['123456789@lid'],
    mentionsSelf: true,
    replyHandle: 'r'.repeat(32),
    ...fields,
  });
}
export function memoryFor(t: TestContext, overrides = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'group-'));
  const memory = new Memory({
    dataDir,
    groupId: 'unit-test',
    embeddings: false,
    fetchImportedLinks: false,
    ...overrides,
  });
  t.after(() => {
    memory.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return memory;
}
export function fakeGate(overrides: Partial<Gateway> = {}): Gateway {
  async function unexpected(): Promise<never> {
    throw new Error('Unexpected gate operation');
  }
  return {
    complete: unexpected,
    transcribe: unexpected,
    embed: unexpected,
    read: unexpected,
    search: unexpected,
    github: unexpected,
    issue: unexpected,
    apiConnections: unexpected,
    api: unexpected,
    checkApi: unexpected,
    ...overrides,
  };
}

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import {
  makeEventBuffer,
  WAMessageStubType,
  type UserFacingSocketConfig,
  type WASocket,
  type WAMessage,
  type downloadContentFromMessage,
} from 'baileys';
import qr from 'qrcode-terminal';
import { type ChatEvent } from '../../../src/shared/event.ts';
import { startWhatsApp } from '../src/index.ts';
import { run, type Options } from '../src/runtime.ts';
import { openState, authentication } from '../src/state.ts';
import { GateAgent } from '../src/gate.ts';

const groupId = '300@g.us';
const key = { remoteJid: groupId, id: 'id1', participant: '99@lid', fromMe: false };
const frame: WAMessage = {
  key,
  messageTimestamp: 99,
  message: {
    imageMessage: {
      caption: 'test',
      directPath: '/test?signature=private',
      mediaKey: Buffer.alloc(32, 42),
      mimetype: 'image/jpeg',
      contextInfo: { mentionedJid: ['777@lid'], quotedMessage: { conversation: 'SECRET' } },
    },
  },
};

function setup(t: TestContext, paired = true) {
  const dataDir = mkdtempSync(join(tmpdir(), 'wa-test-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  if (paired) {
    const db = openState(dataDir, groupId);
    const { auth, save } = authentication(db, groupId);
    auth.creds.me = { id: '333:1@s.whatsapp.net', lid: '777:1@lid' };
    save();
    db.close();
  }
  const events: ChatEvent[] = [];
  const options: Options = {
    groupId,
    dataDir,
    gateSocket: join(dataDir, 'fake.sock'),
    gateToken: 'test-only',
    pairing: false,
    deliver: async (e) => {
      events.push(e);
    },
  };
  function start(
    send: WASocket['sendMessage'] = async () => undefined,
    download: typeof downloadContentFromMessage = async () => {
      throw Error('unexpected download');
    },
  ) {
    let config!: UserFacingSocketConfig;
    let ev!: WASocket['ev'];
    const api = run(
      options,
      (c) => {
        config = c;
        ev = makeEventBuffer(c.logger!);
        return {
          ev,
          status: 'open',
          connect: async () => {},
          destroy: async () => ev.destroy(),
          sendMessage: send,
        };
      },
      download,
    );
    t.after(() => api.close());
    return { api, ev, config };
  }
  return { start, events, options };
}

test('startup requires pairing, with QR suppressed outside explicit terminal mode', async (t) => {
  const { options } = setup(t, false);
  await assert.rejects(startWhatsApp(options), /explicit pairing/);
  const original = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
  try {
    await assert.rejects(startWhatsApp({ ...options, pairing: true }), /private terminal/);
  } finally {
    if (original) Object.defineProperty(process.stdout, 'isTTY', original);
    else Reflect.deleteProperty(process.stdout, 'isTTY');
  }
  const { start } = setup(t);
  const { ev } = start();
  const generate = t.mock.method(qr, 'generate', () => {});
  ev.emit('connection.update', { qr: 'SECRET' });
  assert.equal(generate.mock.callCount(), 0);
});

test('socket drops unrelated data and distinguishes offline, live and buffered mutations', async (t) => {
  const { events, start, options } = setup(t);
  const { ev, config, api } = start();
  assert.equal(config.logger?.level, 'silent');
  assert.equal(config.shouldSyncHistoryMessage?.({}), false);
  assert.equal(config.autoImportGroupHistory, false);
  assert.ok(config.agent instanceof GateAgent);
  assert.equal(config.shouldIgnoreJid?.(groupId), false);
  for (const remoteJid of ['888@g.us', '997@s.whatsapp.net', '33@lid', 'status@broadcast']) {
    assert.equal(config.shouldIgnoreJid?.(remoteJid), true);
    const outside = { ...key, remoteJid };
    ev.emit('messages.upsert', {
      type: 'notify',
      messages: [{ key: outside, messageTimestamp: 1, message: { conversation: 'SECRET' } }],
    });
    ev.emit('messages.update', [
      { key: outside, update: { messageStubType: WAMessageStubType.REVOKE } },
    ]);
    ev.emit('messages.delete', { jid: remoteJid, all: true });
  }
  assert.equal(events.length, 0);
  ev.emit('messages.upsert', { type: 'notify', messages: [frame, frame] });
  ev.emit('messages.upsert', {
    type: 'append',
    messages: [{ ...frame, key: { ...key, id: 'id2' } }],
  });
  ev.emit('messages.upsert', {
    type: 'notify',
    requestId: 'recovery',
    messages: [{ ...frame, key: { ...key, id: 'id3' } }],
  });
  ev.emit('messages.update', [
    {
      key,
      update: {
        message: { editedMessage: { message: { conversation: 'changed' } } },
        messageTimestamp: 101,
      },
    },
  ]);
  ev.emit('messages.update', [
    {
      key,
      update: {
        message: null,
        messageStubType: WAMessageStubType.REVOKE,
        key: { ...key, id: 'action' },
      },
    },
  ]);
  ev.emit('messages.delete', { keys: [key] });
  await setImmediate();
  assert.deepEqual(
    events.map((e) => [e.kind, e.messageId, e.origin, !!e.replyHandle]),
    [
      ['message', 'id1', 'live', true],
      ['message', 'id2', 'history', false],
      ['message', 'id3', 'history', false],
      ['edit', 'id1', 'live', false],
      ['delete', 'id1', 'live', false],
    ],
  );
  assert.equal(events[3]?.text, 'changed');
  await assert.rejects(api.reply(events[0]!.replyHandle!, 'late'));
  assert.ok(!JSON.stringify(events).includes('private'));
  await api.close();
  assert.ok(!readFileSync(join(options.dataDir, 'whatsapp/state.sqlite')).includes('SECRET'));
});

test('a lost acknowledgement retries with identical handles, including across restart', async (t) => {
  const { events, options, start } = setup(t);
  let fail = true;
  options.deliver = async (e) => {
    events.push(e);
    if (fail) throw new Error('core down');
  };
  const first = start();
  first.ev.emit('messages.upsert', { type: 'notify', messages: [frame] });
  await setImmediate();
  await first.api.close();
  assert.equal(events.length, 1);
  const second = start();
  await setImmediate();
  fail = false;
  await t.waitFor(() => assert.equal(events.length, 3), { timeout: 3000 });
  assert.deepEqual(events[1], events[0]);
  assert.deepEqual(events[2], events[0]);
  await second.api.close();
  const third = start();
  third.ev.emit('messages.upsert', { type: 'notify', messages: [frame] });
  await setImmediate();
  assert.equal(events.length, 3);
});

test('a reply is bound to its original key and consumed before a concurrent or ambiguous send', async (t) => {
  const { events, start } = setup(t);
  const sent: Parameters<WASocket['sendMessage']>[] = [];
  const { ev, api } = start(async (...args) => {
    sent.push(args);
    await setImmediate();
    throw new Error('SECRET');
  });
  ev.emit('messages.upsert', { type: 'notify', messages: [frame] });
  const handle = events[0]!.replyHandle!;
  const text = 'See https://example.org';
  await assert.rejects(api.reply(groupId, text));
  await assert.rejects(api.reply(handle, ''));
  const attempted = assert.rejects(api.reply(handle, text), {
    message: 'WhatsApp reply outcome unknown',
  });
  await assert.rejects(api.reply(handle, text), /consumed/);
  await attempted;
  await api.close();
  await assert.rejects(start().api.reply(handle, text), /consumed/);
  assert.deepEqual(sent, [
    [groupId, { text, linkPreview: null }, { quoted: { key, message: { conversation: '' } } }],
  ]);
});

test('only a live scoped media handle can retrieve complete authenticated bytes', async (t) => {
  const { events, start } = setup(t);
  const streams: PassThrough[] = [];
  const { api, ev } = start(undefined, async (ref, kind, opts) => {
    assert.deepEqual(ref, {
      directPath: '/test?signature=private',
      mediaKey: Buffer.alloc(32, 42),
    });
    assert.equal(kind, 'image');
    assert.ok(opts?.agent instanceof GateAgent);
    assert.equal(opts?.host, 'mmg.whatsapp.net');
    const stream = new PassThrough();
    streams.push(stream);
    return stream;
  });
  ev.emit('messages.upsert', { type: 'notify', messages: [frame] });
  const handle = events[0]!.attachments[0]!.handle;
  await assert.rejects(api.media('https://example.org'));
  await assert.rejects(api.media(events[0]!.replyHandle!));
  assert.equal(streams.length, 0);
  const success = api.media(handle);
  streams[0]!.end('bytes');
  assert.deepEqual(await success, Buffer.from('bytes'));
  const failed = assert.rejects(api.media(handle), { message: 'WhatsApp media unavailable' });
  streams[1]!.write('partial');
  await setImmediate();
  streams[1]!.destroy(new Error('SECRET'));
  await failed;
  const oversized = assert.rejects(api.media(handle), /unavailable/);
  const chunk = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < 33; i++) streams[2]!.write(chunk);
  streams[2]!.end();
  await oversized;
  const revoked = assert.rejects(api.media(handle), /unavailable/);
  ev.emit('messages.delete', { keys: [key] });
  streams[3]!.end('revoked');
  await revoked;
  await assert.rejects(api.media(handle));
  assert.equal(streams.length, 4);
});

test('pairing announces success once, after the authenticated restart and credential save', async (t) => {
  const { options, start } = setup(t, false);
  options.pairing = true;
  const original = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
  try {
    const generate = t.mock.method(qr, 'generate', () => {});
    const info = t.mock.method(console, 'info', () => {});
    const { ev, config, api } = start();
    ev.emit('connection.update', { qr: 'synthetic' });
    assert.equal(generate.mock.callCount(), 1);
    const me = { id: '333:1@s.whatsapp.net', lid: '777:1@lid' };
    config.auth.creds.me = me;
    ev.emit('creds.update', { me });
    ev.emit('connection.update', { isNewLogin: true });
    assert.equal(info.mock.callCount(), 0);
    ev.emit('connection.update', { connection: 'open' });
    ev.emit('connection.update', { connection: 'open' });
    assert.equal(info.mock.callCount(), 1);
    assert.deepEqual(info.mock.calls[0]!.arguments, [
      'WhatsApp paired. Credentials saved. You can stop the pairing container now.',
    ]);
    await api.close();
    const db = openState(options.dataDir, groupId);
    assert.deepEqual(authentication(db, groupId).auth.creds.me, me);
    db.close();
  } finally {
    if (original) Object.defineProperty(process.stdout, 'isTTY', original);
    else Reflect.deleteProperty(process.stdout, 'isTTY');
  }
});

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import {
  makeEventBuffer,
  makeWASocket,
  MessageSecretStore,
  messageSecretCrypto,
  proto,
  SECRET_ENC_TYPE,
  WAMessageStubType,
  type UserFacingSocketConfig,
  type WASocket,
  type WAMessage,
  type downloadContentFromMessage,
} from 'baileys';
import qr from 'qrcode-terminal';
import { InvalidCapability, TooLarge } from '../../../src/shared/adapter.ts';
import { type ChatEvent } from '../../../src/shared/event.ts';
import { startBaileys } from '../src/index.ts';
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

function setup(t: TestContext, paired = true, now = () => 100_000) {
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
  const reactions: unknown[] = [];
  const options: Options = {
    groupId,
    dataDir,
    gateSocket: join(dataDir, 'fake.sock'),
    gateToken: 'test-only',
    pairing: false,
    maxMediaBytes: 2 * 1024 * 1024,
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
          messageSecretStore: new MessageSecretStore(c.auth.keys, () => c.auth.creds.me?.id),
          status: 'open',
          connect: async () => {
            ev.emit('connection.update', { receivedPendingNotifications: true });
          },
          destroy: async () => ev.destroy(),
          // Kept apart from the texts, which most tests are about.
          sendMessage: async (jid, content, options) => {
            if (!('react' in content)) return send(jid, content, options);
            assert.equal(jid, groupId);
            reactions.push(content.react);
            return undefined;
          },
        };
      },
      download,
      now,
    );
    t.after(() => api.close());
    return { api, ev, config };
  }
  return { start, events, options, reactions };
}

test('startup requires pairing, with QR suppressed outside explicit terminal mode', async (t) => {
  const { options } = setup(t, false);
  await assert.rejects(startBaileys(options), /explicit pairing/);
  const original = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
  try {
    await assert.rejects(startBaileys({ ...options, pairing: true }), /private terminal/);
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
  // Neither unmatched secondary update above can mutate the original.
  await setImmediate();
  assert.equal(events.length, 3);
  ev.emit('messages.delete', { keys: [key] });
  await setImmediate();
  assert.deepEqual(
    events.map((e) => [e.kind, e.messageId, e.origin, !!e.replyHandle]),
    [
      ['message', 'id1', 'live', true],
      ['message', 'id2', 'history', false],
      ['message', 'id3', 'history', false],
      ['delete', 'id1', 'live', false],
    ],
  );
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

test('expired outbox retries and queued tags reach the core only as history after downtime', async (t) => {
  let now = 100_000;
  const { events, options, start } = setup(t, true, () => now);
  options.deliver = async (event) => {
    events.push(event);
    if (events.length === 1) throw Error('offline');
  };
  const first = start();
  const tag = {
    ...frame,
    message: {
      extendedTextMessage: {
        text: 'remember this https://example.org',
        contextInfo: { mentionedJid: ['777@lid'] },
      },
    },
  };
  first.ev.emit('messages.upsert', {
    type: 'notify',
    messages: [tag, { ...tag, key: { ...key, id: 'waiting' } }],
  });
  await setImmediate();
  await first.api.close();
  const live = events[0]!;
  assert.ok(live.replyHandle);
  now += 620_000;
  const second = start();
  await setImmediate();
  assert.equal(events[1]?.eventId, live.eventId);
  assert.deepEqual(
    events.slice(1).map((e) => [e.messageId, e.origin, e.replyHandle]),
    [
      [key.id, 'history', undefined],
      ['waiting', 'history', undefined],
    ],
  );
  await assert.rejects(second.api.prepareReply(live.replyHandle), /consumed/);
  await assert.rejects(second.api.reply(live.replyHandle, 'late'), /consumed/);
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
  await api.prepareReply(handle);
  await api.prepareReply(handle);
  await assert.rejects(api.reply(groupId, text));
  await assert.rejects(api.reply(handle, ''));
  const attempted = assert.rejects(api.reply(handle, text), {
    message: 'WhatsApp reply outcome unknown',
  });
  await assert.rejects(api.reply(handle, text), /consumed/);
  await attempted;
  await assert.rejects(api.prepareReply(handle), /consumed/);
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
  const oversized = assert.rejects(api.media(handle), TooLarge);
  const chunk = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < 3; i++) streams[2]!.write(chunk);
  streams[2]!.end();
  await oversized;
  const revoked = assert.rejects(api.media(handle), InvalidCapability);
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

// Exercise Socket/chats, process-message, the secret store and the real event
// buffer. Never call the real connect or send methods.
function offline(t: TestContext, { options, events } = setup(t)) {
  let socket!: WASocket;
  const api = run(
    options,
    (config) => {
      assert.equal(config.autoConnect, false);
      socket = makeWASocket(config);
      return {
        ev: socket.ev,
        placeholderResendCache: socket.placeholderResendCache,
        messageSecretStore: socket.messageSecretStore,
        status: 'closed',
        connect: async () => {},
        sendMessage: async () => {
          throw Error('unexpected send');
        },
        destroy: socket.destroy,
      };
    },
    async () => {
      throw Error('unexpected download');
    },
    () => 100_000,
  );
  t.after(() => api.close());
  async function flush() {
    socket.ev.flush();
    await setImmediate();
  }
  return { socket, events, flush, api };
}

const protocol = proto.Message.ProtocolMessage.Type;

test('phone recovery retains privacy flags and stays historical without a stanza ID', async (t) => {
  const { socket, events, flush } = offline(t);
  const recovered = [
    { ...frame, key: { ...key, id: 'ordinary' } },
    { ...frame, key: { ...key, id: 'duration' }, ephemeralDuration: 30 },
    { ...frame, key: { ...key, id: 'timestamp' }, ephemeralExpirationTimestamp: 120 },
    { ...frame, key: { ...key, id: 'status' } },
    { ...frame, key: { ...key, id: 'foreign', remoteJid: '999@g.us' } },
  ];
  for (const { key: target } of recovered) {
    await socket.placeholderResendCache.set(target.id, {
      key: { ...key, id: target.id },
      isGroupStatus: target.id === 'status',
    });
  }
  await socket.upsertMessage(
    {
      key: { remoteJid: '333@s.whatsapp.net', id: 'response', fromMe: true },
      message: proto.Message.fromObject({
        protocolMessage: {
          type: protocol.PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE,
          peerDataOperationRequestResponseMessage: {
            peerDataOperationResult: recovered.map((message) => ({
              placeholderMessageResendResponse: {
                webMessageInfoBytes: proto.WebMessageInfo.encode(message).finish(),
              },
            })),
          },
        },
      }),
    },
    'notify',
  );
  await flush();
  socket.ev.buffer();
  for (const requestId of [undefined, '']) {
    socket.ev.emit('messages.upsert', {
      type: 'notify',
      requestId,
      messages: [{ ...frame, key: { ...key, id: 'recovery-' + String(requestId) } }],
    });
  }
  socket.ev.emit('messages.upsert', { type: 'notify', messages: [{ ...frame }] });
  await flush();
  assert.deepEqual(
    events.map((e) => [e.messageId, e.origin, !!e.replyHandle]),
    [
      ['ordinary', 'history', false],
      ['recovery-undefined', 'history', false],
      ['recovery-', 'history', false],
      [key.id, 'live', true],
    ],
  );
});

function mutation(id: string, revoke = false, remoteJid = groupId): WAMessage {
  const action = {
    key: { ...key, remoteJid },
    type: revoke ? protocol.REVOKE : protocol.MESSAGE_EDIT,
    ...(!revoke && { editedMessage: { conversation: id }, timestampMs: 101123 }),
  };
  return {
    key: { ...key, id },
    messageTimestamp: 101,
    message: revoke
      ? { protocolMessage: action }
      : { editedMessage: { message: { protocolMessage: action } } },
  };
}

test('an open connection cannot use a persisted handle ahead of buffered revocations', async (t) => {
  const { events, start } = setup(t);
  const first = start();
  first.ev.emit('messages.upsert', { type: 'notify', messages: [frame] });
  await setImmediate();
  const handle = events[0]!.replyHandle!;
  const media = events[0]!.attachments[0]!.handle;
  await first.api.close();
  let calls = 0;
  const { ev, api } = start(
    async () => {
      calls++;
      return undefined;
    },
    async () => {
      calls++;
      throw Error('unexpected media request');
    },
  );
  ev.emit('connection.update', { connection: 'connecting', receivedPendingNotifications: false });
  ev.emit('connection.update', { connection: 'open' });
  assert.equal(api.connected(), false);
  await assert.rejects(api.prepareReply(handle), /synchronizing/);
  await assert.rejects(api.reply(handle, 'stale'), /synchronizing/);
  await assert.rejects(api.media(media), /synchronizing/);
  ev.buffer();
  ev.emit('messages.upsert', { type: 'append', messages: [mutation('revoke', true)] });
  ev.emit('connection.update', { receivedPendingNotifications: true });
  const pending = [
    assert.rejects(api.prepareReply(handle), /consumed/),
    assert.rejects(api.reply(handle, 'stale'), /consumed/),
    assert.rejects(api.media(media), /media handle/),
  ];
  ev.flush();
  await Promise.all(pending);
  assert.equal(calls, 0);
  assert.equal(api.connected(), true);
  assert.equal(events.at(-1)?.kind, 'delete');
});

test('a valid reply waits for an ordinary batch and spends its handle just once', async (t) => {
  const { events, start } = setup(t);
  let sent = 0;
  const { ev, api } = start(async () => {
    sent++;
    return undefined;
  });
  ev.emit('messages.upsert', { type: 'notify', messages: [frame] });
  const handle = events[0]!.replyHandle!;
  ev.buffer();
  const reply = api.reply(handle, 'Monday');
  assert.equal(sent, 0);
  ev.flush();
  await reply;
  assert.equal(sent, 1);
  await assert.rejects(api.reply(handle, 'again'), /consumed/);
});

test('graceful shutdown persists buffered revocations before releasing storage', async (t) => {
  const { events, start } = setup(t);
  const first = start();
  first.ev.emit('messages.upsert', { type: 'notify', messages: [frame] });
  await setImmediate();
  const handle = events[0]!.replyHandle!;
  first.ev.buffer();
  first.ev.emit('messages.delete', { keys: [key] });
  await first.api.close();
  await assert.rejects(start().api.prepareReply(handle), /consumed/);
  assert.equal(events.at(-1)?.kind, 'delete');
});

test('real secondary updates cannot reintroduce rejected edits or revokes', async (t) => {
  const { socket, events, flush } = offline(t);
  await socket.upsertMessage({ ...frame }, 'notify');
  await flush();
  const targets: string[] = [];
  socket.ev.on('messages.update', (updates) => {
    for (const { key } of updates) targets.push(key.remoteJid + '/' + key.id);
  });
  const rejected = [
    mutation('foreign', false, '999@g.us'),
    mutation('foreign-revoke', true, '999@g.us'),
    { ...mutation('status'), isGroupStatus: true },
    { ...mutation('status-revoke', true), statusKind: 'group' as const },
    {
      ...mutation('different-author'),
      key: { ...key, participant: '22@lid', id: 'different-author' },
    },
    {
      ...mutation('disappearing'),
      message: { ephemeralMessage: { message: mutation('private').message } },
    },
  ];
  for (const action of rejected) {
    await socket.upsertMessage(action, 'notify');
    await flush();
  }
  assert.deepEqual(
    targets,
    rejected.map(() => groupId + '/' + key.id),
  );
  assert.deepEqual(
    events.map((e) => e.text),
    ['test'],
  );
  await socket.upsertMessage(mutation('accepted'), 'append');
  await flush();
  await socket.upsertMessage(
    {
      ...mutation('admin', true),
      key: { ...key, id: 'admin', participant: '22@lid' },
    },
    'notify',
  );
  await flush();
  assert.deepEqual(
    events.map((e) => [e.kind, e.messageId, e.origin, e.senderId, e.text]),
    [
      ['message', key.id, 'live', key.participant, 'test'],
      ['edit', key.id, 'history', key.participant, 'accepted'],
      ['delete', key.id, 'live', '22@lid', ''],
    ],
  );
  assert.equal(events[1]?.timestamp, 101123);
});

test('the real buffer can overwrite the original body or key before flush', async (t) => {
  for (const revoke of [true, false]) {
    const { socket, events, flush } = offline(t);
    const original = { ...frame };
    await socket.upsertMessage(original, 'notify');
    await socket.upsertMessage(mutation('foreign', revoke, '999@g.us'), 'notify');
    await flush();
    if (revoke) assert.equal(original.key.id, 'foreign');
    else assert.equal(original.message?.editedMessage?.message?.conversation, 'foreign');
    assert.deepEqual(
      events.map((e) => [e.kind, e.messageId, e.text]),
      [['message', key.id, 'test']],
    );
  }
});

const secret = Buffer.alloc(32, 17);
function encryptedEdit(
  id: string,
  time: number,
  remoteJid = groupId,
  editedMessage: proto.IMessage = { conversation: 'https://example.org/' + id },
): WAMessage {
  const encIv = Buffer.alloc(12, time);
  const plaintext = proto.Message.encode({
    protocolMessage: {
      type: protocol.MESSAGE_EDIT,
      key: { ...key, remoteJid },
      editedMessage,
      timestampMs: time * 1000 + 123,
    },
  }).finish();
  const encPayload = messageSecretCrypto.encryptAddon(
    plaintext,
    secret,
    encIv,
    key.id,
    { originalSender: key.participant, addonSender: key.participant },
    'Message Edit',
  );
  return {
    key: { ...key, id },
    messageTimestamp: time,
    message: {
      secretEncryptedMessage: {
        targetMessageKey: key,
        secretEncType: SECRET_ENC_TYPE.MESSAGE_EDIT,
        encIv,
        encPayload,
      },
    },
  };
}

test('encrypted edit origin and scope follow the authenticated envelope across buffer flushes', async (t) => {
  const { socket, events, flush } = offline(t);
  const derived: string[] = [];
  socket.ev.on('messages.update', (updates) => {
    for (const { update } of updates)
      derived.push(update.message?.editedMessage?.message?.conversation ?? '');
  });
  await socket.upsertMessage(
    {
      ...frame,
      message: { ...frame.message, messageContextInfo: { messageSecret: secret } },
    },
    'notify',
  );
  await flush();
  await socket.upsertMessage(encryptedEdit('offline', 101), 'append');
  await socket.upsertMessage({ ...encryptedEdit('status', 102), isGroupStatus: true }, 'notify');
  await flush();
  // The event buffer collapsed two edits to one, losing origin and flags.
  assert.deepEqual(derived, ['https://example.org/status']);
  await socket.upsertMessage(encryptedEdit('foreign', 103, '999@g.us'), 'notify');
  await flush();
  assert.equal(derived.at(-1), 'https://example.org/foreign');
  socket.ev.emit('messages.upsert', {
    type: 'notify',
    requestId: 'phone',
    messages: [encryptedEdit('recovery', 104)],
  });
  await flush();
  await socket.upsertMessage(encryptedEdit('online', 105), 'notify');
  await flush();
  socket.ev.emit('messages.upsert', {
    type: 'notify',
    requestId: 'phone',
    messages: [
      { ...encryptedEdit('timed', 106), ephemeralDuration: 30 },
      { ...encryptedEdit('expired', 107), ephemeralExpirationTimestamp: 100 },
      encryptedEdit('after-read', 108, groupId, {
        extendedTextMessage: { text: 'private', contextInfo: { afterReadDuration: 30 } },
      }),
    ],
  });
  await flush();
  assert.deepEqual(
    events.map((e) => [e.kind, e.origin, e.text, e.timestamp]),
    [
      ['message', 'live', 'test', 99000],
      ['edit', 'history', 'https://example.org/offline', 101123],
      ['edit', 'history', 'https://example.org/recovery', 104123],
      ['edit', 'live', 'https://example.org/online', 105123],
    ],
  );
});

test('immediate shutdown persists the pending parent secret for an encrypted edit after restart', async (t) => {
  const fixture = setup(t);
  const first = offline(t, fixture);
  await first.socket.upsertMessage(
    {
      ...frame,
      message: { ...frame.message, messageContextInfo: { messageSecret: secret } },
    },
    'notify',
  );
  first.socket.ev.flush();
  // No setImmediate here. Baileys has queued the secret in memory only.
  await first.api.close();
  const second = offline(t, fixture);
  await second.socket.upsertMessage(encryptedEdit('restarted', 101), 'notify');
  await second.flush();
  assert.equal(second.events.at(-1)?.kind, 'edit');
  assert.equal(second.events.at(-1)?.text, 'https://example.org/restarted');
});

test('graceful shutdown waits for an encrypted edit before reusing the account', async (t) => {
  const fixture = setup(t);
  const first = offline(t, fixture);
  await first.socket.upsertMessage(
    {
      ...frame,
      message: { ...frame.message, messageContextInfo: { messageSecret: secret } },
    },
    'notify',
  );
  await first.flush();
  const handle = first.events[0]!.replyHandle!;
  first.socket.ev.buffer();
  first.socket.ev.emit('messages.upsert', {
    type: 'append',
    messages: [encryptedEdit('waiting', 101)],
  });
  await first.api.close();
  await assert.rejects(fixture.start().api.prepareReply(handle), /consumed/);
  assert.equal(fixture.events.at(-1)?.kind, 'edit');
});

test('an encrypted edit cannot supply its own alias to reconcile a different parent author', async (t) => {
  const { socket, events, flush } = offline(t);
  await socket.upsertMessage(
    {
      ...frame,
      message: { ...frame.message, messageContextInfo: { messageSecret: secret } },
    },
    'notify',
  );
  await flush();
  const edit = encryptedEdit('mismatch', 101);
  const other = '414@s.whatsapp.net';
  edit.key.participantAlt = other;
  edit.message!.secretEncryptedMessage!.targetMessageKey = { ...key, participant: other };
  await socket.upsertMessage(edit, 'notify');
  await flush();
  assert.deepEqual(
    events.map((event) => event.kind),
    ['message'],
  );
});

test('local group aliases resolve an encrypted edit after a PN to LID switch', async (t) => {
  const { socket, events, flush } = offline(t);
  const pn = '414@s.whatsapp.net';
  await socket.upsertMessage(
    {
      ...frame,
      key: { ...key, participant: pn, participantAlt: key.participant },
      message: { ...frame.message, messageContextInfo: { messageSecret: secret } },
    },
    'notify',
  );
  await flush();
  // No account directory or alternate on the edit. The parent secret lives
  // under the PN, while both encrypted authors and the target are now LIDs.
  await socket.upsertMessage(encryptedEdit('changed', 110), 'notify');
  await flush();
  const damaged = encryptedEdit('tampered', 111);
  const payload = damaged.message!.secretEncryptedMessage!.encPayload!;
  payload[0] = payload[0]! ^ 1;
  await socket.upsertMessage(damaged, 'notify');
  await flush();
  assert.deepEqual(
    events.map((e) => [e.kind, e.senderId, e.text]),
    [
      ['message', key.participant, 'test'],
      ['edit', key.participant, 'https://example.org/changed'],
    ],
  );
});

test('terminal disconnections notify the operator without exposing the original error', (t) => {
  const { config, api } = setup(t).start();
  assert.equal(api.connected(), true);
  const logged = t.mock.method(console, 'error', () => {});
  const policy = config.reconnect;
  assert.ok(typeof policy === 'function');
  const context = {
    attempt: 1,
    initiatedBy: 'server' as const,
    statusCode: 401,
    isLoggedIn: true,
    error: new Error('secret'),
  };
  assert.equal(policy(context), false);
  assert.equal(logged.mock.callCount(), 1);
  assert.doesNotMatch(JSON.stringify(logged.mock.calls[0]?.arguments), /secret/);
  assert.equal(policy({ ...context, statusCode: 515 }), 0);
  assert.equal(logged.mock.callCount(), 1);
});
test('a delayed notify batch after downtime cannot trigger a stale reply', async (t) => {
  const { options, events } = setup(t);
  let ev!: WASocket['ev'];
  const api = run(
    options,
    (c) => {
      ev = makeEventBuffer(c.logger!);
      return {
        ev,
        messageSecretStore: new MessageSecretStore(c.auth.keys, () => c.auth.creds.me?.id),
        status: 'open',
        connect: async () => {},
        destroy: async () => ev.destroy(),
        sendMessage: async () => undefined,
      };
    },
    async () => {
      throw Error('unexpected download');
    },
  );
  t.after(() => api.close());
  ev.emit('messages.upsert', { type: 'notify', messages: [frame] });
  await setImmediate();
  assert.equal(events[0]?.origin, 'history');
  assert.equal(events[0]?.replyHandle, undefined);
});

test("a sent reply is recorded as the account's own message and only a live quote of it gets a handle", async (t) => {
  const { events, start } = setup(t);
  const sent: unknown[] = [];
  const send: WASocket['sendMessage'] = async (...args) => {
    sent.push(args[2]?.quoted?.key.id);
    return { key: { remoteJid: groupId, fromMe: true, id: 'sent' + sent.length } };
  };
  const first = start(send);
  first.ev.emit('messages.upsert', { type: 'notify', messages: [frame] });
  await first.api.reply(events[0]!.replyHandle!, 'Monday');
  await setImmediate();
  const { eventId, ...own } = events[1]!;
  assert.match(eventId, /^[0-9a-f]{64}$/);
  assert.deepEqual(own, {
    groupId,
    messageId: 'sent1',
    senderId: '333@s.whatsapp.net',
    timestamp: 100_000,
    kind: 'message',
    origin: 'live',
    fromMe: true,
    forwarded: false,
    text: 'Monday',
    mentions: [],
    mentionsSelf: false,
    quotedId: 'id1',
    attachments: [],
  });
  await first.api.close();

  const { ev, api } = start(send);
  const quote = (id: string, stanzaId: string, context = {}, fromMe = false): WAMessage => ({
    key: { ...key, id, fromMe },
    messageTimestamp: 100,
    message: {
      extendedTextMessage: {
        text: 'why?',
        contextInfo: { stanzaId, quotedMessage: { conversation: 'SECRET' }, ...context },
      },
    },
  });
  ev.emit('messages.upsert', {
    type: 'notify',
    messages: [
      quote('other', 'id1'),
      quote('forwarded', 'sent1', { isForwarded: true }),
      quote('mine', 'sent1', {}, true),
      quote('elsewhere', 'sent1', { remoteJid: '400@g.us' }),
    ],
  });
  ev.emit('messages.upsert', { type: 'append', messages: [quote('old', 'sent1')] });
  ev.emit('messages.upsert', { type: 'notify', messages: [quote('live', 'sent1')] });
  await t.waitFor(() => assert.equal(events.length, 8));
  for (const event of events.slice(2, 7)) {
    assert.equal(event.replyHandle, undefined);
    assert.ok(!JSON.stringify(event).includes('SECRET'));
  }
  const { messageId, quotesSelf, mentionsSelf, replyHandle } = events[7]!;
  assert.deepEqual([messageId, quotesSelf, mentionsSelf], ['live', true, false]);
  await api.reply(replyHandle!, 'Because the schedule changed');
  assert.deepEqual(sent, ['id1', 'live']);
  await t.waitFor(() => assert.equal(events[8]?.quotedId, 'live'));
});

test('a planned message goes out only when enabled, once per trace, and is recorded like a reply', async (t) => {
  const { events, start, options } = setup(t);
  const sent: unknown[] = [];
  const send: WASocket['sendMessage'] = async (...args) => {
    sent.push([args[1], args[2]?.quoted?.key ?? null]);
    return { key: { remoteJid: groupId, fromMe: true, id: 'sent' + sent.length } };
  };
  const off = start(send);
  assert.equal(off.api.post, undefined);
  await off.api.close();

  options.schedules = true;
  const { ev, api } = start(send);
  ev.emit('messages.upsert', { type: 'notify', messages: [frame] });
  await t.waitFor(() => assert.equal(events.length, 1));
  const trace = 'a'.repeat(32);
  await api.post!('Standup in ten minutes', trace, 'id1');
  await assert.rejects(api.post!('Standup in ten minutes', trace, 'id1'), InvalidCapability);
  await api.post!('No request left to quote', 'b'.repeat(32), 'gone');
  await assert.rejects(api.post!(' ', 'c'.repeat(32)));
  assert.deepEqual(sent, [
    [{ text: 'Standup in ten minutes', linkPreview: null }, key],
    [{ text: 'No request left to quote', linkPreview: null }, null],
  ]);
  // The core stores the agent's own message, and a reply to it is addressed to the agent.
  await t.waitFor(() => assert.equal(events.length, 3));
  assert.partialDeepStrictEqual(events.slice(1), [
    { messageId: 'sent1', fromMe: true, text: 'Standup in ten minutes', quotedId: 'id1' },
    { messageId: 'sent2', fromMe: true, text: 'No request left to quote' },
  ]);
  assert.equal(events[2]!.quotedId, undefined);
});

test('a tag carries 👀 until its reply was submitted, also when nobody knows whether it arrived', async (t) => {
  const { events, start, reactions } = setup(t);
  const { ev, api } = start(async () => {
    throw new Error('timeout');
  });
  ev.emit('messages.upsert', { type: 'notify', messages: [frame] });
  await t.waitFor(() => assert.deepEqual(reactions, [{ text: '👀', key }]));
  await assert.rejects(api.reply(events[0]!.replyHandle!, 'Monday'), /unknown/);
  await t.waitFor(() => assert.deepEqual(reactions.slice(1), [{ text: '', key }]));
  // A reaction, such as one from the account's own phone, is no message for the core.
  for (const fromMe of [true, false])
    ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { ...key, id: 'reaction', fromMe },
          messageTimestamp: 99,
          message: { reactionMessage: { text: '👀', key } },
        },
      ],
    });
  await setImmediate();
  assert.equal(events.length, 1);
});

test('what was left on a message is taken off once a restarted adapter is connected', async (t) => {
  let now = 100_000;
  const { events, start, reactions } = setup(t, true, () => now);
  const first = start();
  first.ev.emit('messages.upsert', { type: 'notify', messages: [frame] });
  await t.waitFor(() => assert.equal(reactions.length, 1));
  await first.api.close();
  now += 620_000;
  const { api } = start();
  await t.waitFor(() => assert.deepEqual(reactions.slice(1), [{ text: '', key }]));
  await api.react(events[0]!.replyHandle!, true);
  await setImmediate();
  assert.equal(reactions.length, 2);
});

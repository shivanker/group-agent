import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { ChatEvent } from '../shared/event.ts';
import { listenLocal } from '../shared/rpc.ts';
import { adapterServer, delivery } from './adapter.ts';
import { demo, endpoint, group, run } from './common.ts';

// A second of silence exercises the real audio pipeline. The offline model
// supplies the scripted transcript. No real audio or account is involved.
function wav() {
  const bytes = Buffer.alloc(44 + 16000 * 2);
  bytes.write('RIFF');
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(16000, 24);
  bytes.writeUInt32LE(32000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(bytes.length - 44, 40);
  return bytes;
}

run(async () => {
  if (!demo) throw new Error('Synthetic replay disabled for live groups');
  const adapter = endpoint('adapter'),
    gate = endpoint('gate-adapter');
  const submit = delivery(group, endpoint('core'), gate);
  const nonce = randomBytes(16).toString('hex');
  const media = nonce + '-audio',
    handle = nonce + '-reply';
  const done = Promise.withResolvers<string>();
  let replies = 0;
  const server = adapterServer(
    {
      media: async (key) => {
        if (key !== media) throw new Error('Unknown synthetic attachment');
        return wav();
      },
      reply: async (key, text) => {
        if (key !== handle || ++replies !== 1) throw new Error('Invalid synthetic reply');
        done.resolve(text);
      },
    },
    adapter.token,
    gate,
  );
  await listenLocal(server, adapter.socketPath);
  const now = Date.now();
  function event(suffix: string, text: string, extra: Partial<ChatEvent> = {}): ChatEvent {
    return {
      eventId: nonce + suffix,
      messageId: nonce + suffix,
      senderId: 'synthetic-person',
      groupId: group,
      timestamp: now,
      origin: 'live',
      kind: 'message',
      mentions: [],
      mentionsSelf: false,
      forwarded: false,
      fromMe: false,
      attachments: [],
      text,
      ...extra,
    };
  }
  try {
    await submit(
      event('voice', '', {
        timestamp: now - 3000,
        attachments: [{ kind: 'audio', handle: media, mime: 'audio/wav' }],
      }),
    );
    await submit(
      event('schedule', 'Revised schedule https://example.org/schedule', { timestamp: now - 2000 }),
    );
    await submit(event('decision', 'Proposed for Friday.', { timestamp: now - 1500 }));
    await submit(
      event('revision', 'Confirmed for Monday.', {
        kind: 'edit',
        messageId: nonce + 'decision',
        timestamp: now - 1000,
      }),
    );
    await submit(event('plain', '@agent when is release?'));
    const question = event('tag', '@agent when is release?', {
      mentions: ['agent'],
      mentionsSelf: true,
      replyHandle: handle,
      quotedId: nonce + 'decision',
    });
    await submit(question);
    await submit(question);
    const timeout = setTimeout(() => done.reject(new Error('No synthetic reply')), 20_000);
    const text = await done.promise.finally(() => clearTimeout(timeout));
    await delay(600);
    if (replies !== 1 || !text.includes('Monday') || !text.includes('Confirmed for Monday.'))
      throw new Error('Unexpected reply');
    console.info('Offline replay passed. One reply for the repeated tag.\n\n' + text);
  } finally {
    server.close();
  }
});

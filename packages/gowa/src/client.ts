import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { request } from 'node:http';
import { join, resolve } from 'node:path';
import { TooLarge } from '../../../src/shared/adapter.ts';
import { readBytes } from '../../../src/shared/rpc.ts';
import { chatId } from '../../../src/shared/event.ts';
import { user } from '../../../src/transport/queue.ts';
import type { MediaRef } from './normalize.ts';

export function gowaClient(options: {
  port: number;
  deviceId: string;
  auth: string;
  groupId: string;
  self: string;
}) {
  const { port, deviceId, auth, groupId } = options;
  const self = user(options.self);
  if (!chatId.safeParse(groupId).success || groupId === self || !deviceId.trim())
    throw new Error('Invalid GOWA destination or device');

  function call(
    path: string,
    timeoutMs: number,
    fields?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const body = fields && Buffer.from(JSON.stringify(fields));
    return new Promise((resolve, reject) => {
      const req = request(
        {
          hostname: '127.0.0.1',
          port,
          auth,
          agent: false,
          method: body ? 'POST' : 'GET',
          path,
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            // GOWA applies QueryUnescape to this header.
            'X-Device-Id': encodeURIComponent(deviceId),
            ...(body && { 'Content-Type': 'application/json', 'Content-Length': body.length }),
          },
        },
        async (res) => {
          try {
            if (res.statusCode !== 200) throw new Error();
            const reply = JSON.parse((await readBytes(res, 64 * 1024)).toString());
            if (reply.code !== 'SUCCESS' || !reply.results) throw new Error();
            resolve(reply.results);
          } catch {
            res.destroy();
            reject(new Error('Invalid GOWA response'));
          }
        },
      );
      req.on('error', reject);
      req.end(body);
    });
  }

  return {
    async ready(): Promise<boolean> {
      if (!self?.endsWith('@s.whatsapp.net')) return false;
      try {
        const status = await call('/app/status', 2_000);
        return (
          status.device_id === deviceId &&
          status.is_connected === true &&
          status.is_logged_in === true &&
          typeof status.jid === 'string' &&
          user(status.jid) === self
        );
      } catch {
        return false;
      }
    },
    /**
     * Returns the ID of the message that GOWA sent. A planned message, and in a direct chat an
     * answer to the latest message, quote nothing.
     */
    async send(messageId: string | undefined, text: string): Promise<string> {
      // GOWA parses @digits even inside URLs and even with an empty mentions list.
      if (messageId === '' || /@\d/.test(text)) throw new Error('Unsafe GOWA reply');
      const result = await call('/send/message', 10_000, {
        phone: groupId,
        message: text,
        reply_message_id: messageId,
      });
      if (typeof result.message_id !== 'string' || !result.message_id)
        throw new Error('Missing GOWA message ID');
      return result.message_id;
    },
    /**
     * GOWA looks up the message's author itself. An empty emoji takes the reaction off. It sends
     * one thing at a time, so what follows a call that timed out here still arrives after it.
     */
    async react(messageId: string, emoji: string) {
      const path = `/message/${encodeURIComponent(messageId)}/reaction`;
      await call(path, 5_000, { phone: groupId, emoji });
    },
  };
}

export async function readMedia(
  mediaDir: string,
  ref: MediaRef,
  maxBytes: number,
): Promise<Buffer> {
  const name = ref.path;
  if (!name || name === '.' || name === '..' || /[/\\\0]/.test(name))
    throw new Error('Invalid GOWA media path');
  const dir = resolve(mediaDir);
  if ((await realpath(dir)) !== dir) throw new Error('Unsafe GOWA media directory');
  await using file = await open(
    join(dir, name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  const stat = await file.stat();
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe GOWA media file');
  if (stat.size > maxBytes) throw new TooLarge('GOWA media too large');
  // One buffer of the known size, because collecting chunks would hold a large file twice.
  // Its extra byte detects growth after stat.
  const space = Buffer.allocUnsafe(stat.size + 1);
  let size = 0;
  for (let read = -1; read; size += read)
    read = (await file.read(space, size, space.length - size)).bytesRead;
  const bytes = space.subarray(0, size);
  if (size !== stat.size || createHash('sha256').update(bytes).digest('base64') !== ref.sha256)
    throw new Error('Invalid GOWA media content');
  return bytes;
}

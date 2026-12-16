import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { request } from 'node:http';
import { join, resolve } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { readBytes } from '../../../src/shared/rpc.ts';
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
  if (!/^\d+(?:-\d+)?@g\.us$/.test(groupId) || !deviceId.trim())
    throw new Error('Invalid GOWA destination or device');

  function call(body?: Buffer): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          hostname: '127.0.0.1',
          port,
          auth,
          agent: false,
          method: body ? 'POST' : 'GET',
          path: body ? '/send/message' : '/app/status',
          signal: AbortSignal.timeout(body ? 10_000 : 2_000),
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
        const status = await call();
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
    /** Returns the ID of the message that GOWA sent. Only a planned message quotes nothing. */
    async send(messageId: string | undefined, text: string): Promise<string> {
      // GOWA parses @digits even inside URLs and even with an empty mentions list.
      if (messageId === '' || /@\d/.test(text)) throw new Error('Unsafe GOWA reply');
      const result = await call(
        Buffer.from(JSON.stringify({ phone: groupId, message: text, reply_message_id: messageId })),
      );
      if (typeof result.message_id !== 'string' || !result.message_id)
        throw new Error('Missing GOWA message ID');
      return result.message_id;
    },
  };
}

export async function readMedia(mediaDir: string, ref: MediaRef): Promise<Buffer> {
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
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 32 * 1024 * 1024)
    throw new Error('Unsafe GOWA media file');
  // end is inclusive. Read at most one extra byte to detect growth after stat.
  const bytes = await buffer(file.createReadStream({ end: stat.size, autoClose: false }));
  if (
    bytes.length !== stat.size ||
    createHash('sha256').update(bytes).digest('base64') !== ref.sha256
  )
    throw new Error('Invalid GOWA media content');
  return bytes;
}

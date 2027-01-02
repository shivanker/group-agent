// Host-only entry point. The systemd unit exposes a small subset of the checkout.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { z } from 'zod';
import { startGowa } from '../../packages/gowa/src/runtime.ts';
import type { Endpoint } from '../shared/rpc.ts';
import { mediaLimit } from './adapter.ts';

process.umask(0o077);
function endpoint(name: 'core' | 'gate-adapter' | 'adapter'): Endpoint {
  const token = readFileSync('secrets/live/' + name, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error();
  return { token, socketPath: 'data/live/ipc/' + name + '/api.sock' };
}

async function main() {
  const port = z.coerce.number().int().min(1024).max(65535);
  const env = z
    .object({
      MODE: z.literal('live'),
      WHATSAPP_TRANSPORT: z.literal('gowa'),
      GROUP_ID: z.string().regex(/^(?:\d+(?:-\d+)?@g\.us|\d+@s\.whatsapp\.net)$/),
      GOWA_MODE: z.enum(['intake', 'live']),
      SCHEDULES: z.enum(['true', 'false']).default('false'),
      TOOL_PERMIT_URL: z.string().default(''),
      MAX_MEDIA_MB: z.string().optional(),
      GOWA_SELF_JID: z.string().regex(/^\d+@s\.whatsapp\.net$/),
      GOWA_SELF_LID: z
        .string()
        .regex(/^(?:\d+@lid)?$/)
        .optional(),
      GOWA_DEVICE_ID: z.string().min(1),
      GOWA_PORT: port,
      GOWA_WEBHOOK_PORT: port,
    })
    .parse(parseEnv(readFileSync('.env.live', 'utf8')));
  // In a direct chat the person's deletions can name the chat by the account's LID.
  if (env.GROUP_ID.endsWith('@s.whatsapp.net') && !env.GOWA_SELF_LID) {
    console.error('A direct chat needs GOWA_SELF_LID in .env.live.');
    process.exit(1);
  }
  const root = join(homedir(), 'whatsapp');
  const { APP_BASIC_AUTH: auth, WHATSAPP_WEBHOOK_SECRET: secret } = parseEnv(
    readFileSync(join(root, 'gowa.env'), 'utf8'),
  );
  if (!auth || !/^[^:,]+:[^,]+$/.test(auth) || !secret || secret.length < 24) throw new Error();
  const service = await startGowa({
    port: env.GOWA_PORT,
    webhookPort: env.GOWA_WEBHOOK_PORT,
    deviceId: env.GOWA_DEVICE_ID,
    mode: env.GOWA_MODE,
    // The outcome of an API request is posted the same way as a planned message.
    schedules: env.SCHEDULES === 'true' || !!env.TOOL_PERMIT_URL,
    maxMediaBytes: mediaLimit(env.MAX_MEDIA_MB),
    groupId: env.GROUP_ID,
    self: env.GOWA_SELF_JID,
    lid: env.GOWA_SELF_LID || undefined,
    secret,
    auth,
    dataDir: 'data/live/adapter',
    mediaDir: join(root, 'data/gowa/statics/media'),
    core: endpoint('core'),
    gate: endpoint('gate-adapter'),
    adapter: endpoint('adapter'),
  });
  console.info('GOWA adapter ready in', env.GOWA_MODE, 'mode.');
  let closing = false;
  const stop = async () => {
    if (closing) return;
    closing = true;
    await service.close();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

function fatal() {
  console.error('GOWA adapter failed. Check the settings, permissions, state and listeners.');
  process.exit(1);
}
process.on('uncaughtException', fatal);
process.on('unhandledRejection', fatal);
main().catch(fatal);

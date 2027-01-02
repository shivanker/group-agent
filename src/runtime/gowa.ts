// Host-only entry point for one instance, named as its argument (default live). The
// systemd unit that ./agent unit renders exposes a small subset of the checkout.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { z } from 'zod';
import { startGowa } from '../../packages/gowa/src/runtime.ts';
import type { Endpoint } from '../shared/rpc.ts';
import { mediaLimit } from './adapter.ts';

function endpoint(instance: string, name: 'core' | 'gate-adapter' | 'adapter'): Endpoint {
  const token = readFileSync(`secrets/${instance}/${name}`, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error();
  return { token, socketPath: `data/${instance}/ipc/${name}/api.sock` };
}

// The file that holds GOWA's or the router's basic-auth pair and webhook secret for this
// instance. Mirrors safeAbsolute in scripts/ops/layout.ts, which the unit binds read-only.
export function gowaEnvFile(setting: string) {
  if (!setting) return join(homedir(), 'whatsapp', 'gowa.env');
  if (!/^\/[A-Za-z0-9._/-]{1,255}$/.test(setting) || /(?:^|\/)\.\.?(?:\/|$)/.test(setting))
    throw new Error();
  return setting;
}

/** Reads and checks an instance's settings and credentials from the working directory. */
export function settings(instance: string) {
  if (!/^[a-z][a-z0-9-]{0,23}$/.test(instance) || ['demo', 'example'].includes(instance))
    throw new Error();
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
      GOWA_ENV_FILE: z.string().default(''),
      // Each needs the router on GOWA_PORT in place of GOWA.
      CALLS: z.enum(['true', 'false']).default('false'),
      AGENT_REQUESTS: z.enum(['true', 'false']).default('false'),
      ANSWER_AGENTS: z.enum(['true', 'false']).default('false'),
    })
    .parse(parseEnv(readFileSync('.env.' + instance, 'utf8')));
  // In a direct chat the person's deletions can name the chat by the account's LID.
  if (env.GROUP_ID.endsWith('@s.whatsapp.net') && !env.GOWA_SELF_LID) {
    console.error('A direct chat needs GOWA_SELF_LID in .env.' + instance + '.');
    process.exit(1);
  }
  // These talk to the router, never to GOWA with its own credentials.
  if ([env.CALLS, env.AGENT_REQUESTS, env.ANSWER_AGENTS].includes('true') && !env.GOWA_ENV_FILE) {
    const message = `CALLS, AGENT_REQUESTS and ANSWER_AGENTS need GOWA_ENV_FILE in .env.${instance}: this agent's router credentials.`;
    console.error(message);
    throw new Error(message);
  }
  const { APP_BASIC_AUTH: auth, WHATSAPP_WEBHOOK_SECRET: secret } = parseEnv(
    readFileSync(gowaEnvFile(env.GOWA_ENV_FILE), 'utf8'),
  );
  if (!auth || !/^[^:,]+:[^,]+$/.test(auth) || !secret || secret.length < 24) throw new Error();
  return { env, auth, secret };
}

async function main(instance: string) {
  const { env, auth, secret } = settings(instance);
  const service = await startGowa({
    port: env.GOWA_PORT,
    webhookPort: env.GOWA_WEBHOOK_PORT,
    deviceId: env.GOWA_DEVICE_ID,
    mode: env.GOWA_MODE,
    // The outcome of an API request, or of another agent's work, is posted the same way as a
    // planned message.
    schedules: env.SCHEDULES === 'true' || !!env.TOOL_PERMIT_URL || env.AGENT_REQUESTS === 'true',
    calls: env.CALLS === 'true',
    agentRequests: env.AGENT_REQUESTS === 'true',
    answerAgents: env.ANSWER_AGENTS === 'true',
    maxMediaBytes: mediaLimit(env.MAX_MEDIA_MB),
    groupId: env.GROUP_ID,
    self: env.GOWA_SELF_JID,
    lid: env.GOWA_SELF_LID || undefined,
    secret,
    auth,
    dataDir: `data/${instance}/adapter`,
    mediaDir: join(homedir(), 'whatsapp/data/gowa/statics/media'),
    core: endpoint(instance, 'core'),
    gate: endpoint(instance, 'gate-adapter'),
    adapter: endpoint(instance, 'adapter'),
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
if (import.meta.main) {
  process.umask(0o077);
  process.on('uncaughtException', fatal);
  process.on('unhandledRejection', fatal);
  main(process.argv[2] ?? 'live').catch(fatal);
}

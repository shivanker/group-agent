import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { Endpoint } from '../shared/rpc.ts';

process.umask(0o077);
const mode = z.enum(['demo', 'live']).parse(process.env.MODE);
export const demo = mode === 'demo';
export const group = demo
  ? 'synthetic'
  : z
      .string()
      .regex(/^(?:\d+(?:-\d+)?@g\.us|\d+@s\.whatsapp\.net)$/)
      .max(256)
      .parse(process.env.GROUP_ID);
export function flag(name: string) {
  return z.enum(['true', 'false']).parse(process.env[name] ?? 'false') === 'true';
}

type SocketName = 'core' | 'adapter' | 'gate-core' | 'gate-adapter';
export function readSecret(secret: SocketName | 'import' | 'members' | 'operator') {
  const token = readFileSync('/run/secrets/' + secret, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('Invalid service secret');
  return token;
}
export function endpoint(name: SocketName, secret: SocketName | 'import' = name): Endpoint {
  return { token: readSecret(secret), socketPath: '/ipc/' + name + '/api.sock' };
}

// Never report raw errors from providers or user-controlled data.
export function run(main: () => Promise<void>) {
  const fatal = () => {
    console.error(
      'Service unavailable. Check the configuration, credentials, storage and dependencies.',
    );
    process.exit(1);
  };
  process.on('uncaughtException', fatal);
  process.on('unhandledRejection', fatal);
  main().catch(fatal);
}

export function onShutdown(close: () => Promise<void> | void) {
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(1), 25_000).unref();
    Promise.resolve(close()).then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

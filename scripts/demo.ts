// Host-side launcher. Keep this runnable from a fresh checkout without npm ci.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { readFileSync } from 'node:fs';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));
const action = process.argv[2] ?? 'start';
if (!['start', 'stop', 'verify'].includes(action)) throw new Error('Use start, verify or stop.');
execFileSync(process.execPath, ['scripts/setup.ts', 'demo'], { stdio: 'inherit' });
const config = parseEnv(readFileSync('.env.demo', 'utf8'));
const port = Number(config.VIEWER_PORT);
if (!Number.isInteger(port) || port < 1024 || port > 65535)
  throw new Error('Invalid demo viewer port');

// Explicit project, profile, network and mode so even an exported live
// configuration cannot start an adapter or mount a live state directory.
function compose(args: string[], input?: string): string {
  return (
    execFileSync(
      'docker',
      [
        'compose',
        '--file',
        'compose.yaml',
        '--project-name',
        'group-agent-demo',
        '--env-file',
        '.env.demo',
        ...args,
      ],
      {
        env: {
          ...process.env,
          ...config,
          MODE: 'demo',
          GATE_NETWORK: 'none',
          COMPOSE_PROFILES: '',
          COMPOSE_FILE: 'compose.yaml',
        },
        encoding: 'utf8',
        input,
        stdio: input === undefined ? 'inherit' : ['pipe', 'pipe', 'inherit'],
      },
    ) ?? ''
  );
}
if (action === 'stop') {
  compose(['down']);
} else {
  const verify = action === 'verify';
  compose(['build', 'core', 'gate', 'viewer', 'replay', ...(verify ? ['whatsapp', 'import'] : [])]);
  compose(['up', '--wait', '--wait-timeout', '60', '-d', 'gate', 'core', 'viewer']);
  compose(['run', '--rm', '--no-deps', '-T', 'replay']);
  const base = 'http://127.0.0.1:' + port;
  if (verify) {
    const { verifyDemo } = await import('./verify-compose.ts');
    await verifyDemo(compose, base);
  }
  console.info('Local request viewer', base);
  console.info('Stop the demo with npm run demo:stop');
}

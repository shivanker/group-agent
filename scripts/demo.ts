// Host-side launcher. Keep this runnable from a fresh checkout without npm ci.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compose as runCompose, containers } from './ops/compose.ts';
import { readConfig } from './ops/config.ts';
import { acquire } from './ops/lock.ts';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));
const action = process.argv[2] ?? 'start';
if (action === 'stop') {
  execFileSync(process.execPath, ['scripts/agent.ts', '--demo', 'stop'], { stdio: 'inherit' });
  process.exit(0);
}
if (!['start', 'verify'].includes(action))
  throw new Error('Use start or verify. Stop the demo with npm run demo:stop.');
const lock = acquire('demo');
try {
  containers('demo'); // Also checks that another checkout does not own this project.
  execFileSync(process.execPath, ['scripts/setup.ts', 'demo'], { stdio: 'inherit' });
  const config = readConfig('demo');
  const compose = (args: string[], input?: string) => runCompose('demo', config, args, input);
  const verify = action === 'verify';
  compose([
    'build',
    'core',
    'gate',
    'viewer',
    'playground',
    'replay',
    ...(verify ? ['baileys', 'import'] : []),
  ]);
  compose(['up', '--wait', '--wait-timeout', '60', '-d', 'gate', 'core', 'viewer', 'playground']);
  compose(['run', '--rm', '--no-deps', '-T', 'replay']);
  const base = 'http://127.0.0.1:' + config.VIEWER_PORT;
  if (verify) {
    const { verifyDemo } = await import('./verify-compose.ts');
    await verifyDemo(compose, base);
  }
  console.info('Local request viewer', base);
  console.info('Private offline playground', 'http://127.0.0.1:4665/');
  console.info('Stop the demo with npm run demo:stop');
} finally {
  lock.close();
}

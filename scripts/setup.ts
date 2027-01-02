import { randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { portClashes } from './ops/instances.ts';
import {
  persistent,
  ipc,
  modeOf,
  optionalKeys,
  providers,
  serviceSecrets,
  validInstance,
} from './ops/layout.ts';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));
process.umask(0o077);
// setup.ts INSTANCE [VIEWER_PORT WEBHOOK_PORT]. Ports create a new named instance.
const [instance = 'demo', viewerPort, webhookPort] = process.argv.slice(2);
if (!validInstance(instance)) throw new Error('Choose demo, live or a lowercase instance name.');
const mode = modeOf(instance);
const fixed = ['live', 'demo'].includes(instance);
const created = ['.env.' + instance, 'data/' + instance, 'secrets/' + instance].filter((path) =>
  lstatSync(path, { throwIfNoEntry: false }),
);
if (viewerPort || webhookPort) {
  if (fixed || !/^\d+$/.test(viewerPort ?? '') || !/^\d+$/.test(webhookPort ?? ''))
    throw new Error('Give both ports only to create a named instance.');
  if (created.length)
    throw new Error(
      `The instance ${instance} already exists. Run setup without ports to repair it.`,
    );
} else if (!fixed && !created.includes('.env.' + instance))
  throw new Error(`Create the instance ${instance} with a viewer port and a webhook port.`);
const uid = process.getuid?.(),
  gid = process.getgid?.();
if (!uid || !gid) throw new Error('Use an unprivileged Linux user with Docker access.');

function ensure(path: string, content?: string) {
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing) {
    if (
      existing.uid !== uid ||
      (content === undefined ? !existing.isDirectory() : !existing.isFile() || existing.nlink !== 1)
    )
      throw new Error('Unsafe path: ' + path);
    chmodSync(path, content === undefined ? 0o700 : 0o600);
  } else if (content === undefined) mkdirSync(path, { mode: 0o700 });
  else writeFileSync(path, content, { mode: 0o600, flag: 'wx' });
}

// A named instance's file also names it, so Compose run by hand with this file cannot
// fall back to MODE and mount the live instance's data and secrets.
let template = readFileSync('.env.example', 'utf8')
  .replace('MODE=demo', 'MODE=' + mode + (fixed ? '' : '\nINSTANCE=' + instance))
  .replace('RUN_AS=1000:1000', `RUN_AS=${uid}:${gid}`)
  .replace('GATE_NETWORK=none', mode === 'live' ? 'GATE_NETWORK=bridge' : 'GATE_NETWORK=none')
  .replace('VIEWER_PORT=4663', 'VIEWER_PORT=' + (viewerPort ?? (mode === 'live' ? 4664 : 4663)));
if (webhookPort) {
  template = template.replace('GOWA_WEBHOOK_PORT=3012', 'GOWA_WEBHOOK_PORT=' + webhookPort);
  const clashes = portClashes(instance, parseEnv(template), true);
  if (clashes.length) throw new Error(clashes.join(' '));
}

for (const base of ['data', 'secrets']) {
  ensure(base);
  ensure(base + '/' + instance);
}
for (const dir of [...persistent, ...ipc]) ensure(`data/${instance}/${dir}`);
// The GOWA adapter unit binds this directory. The first instance made it by hand.
if (webhookPort) ensure(`data/${instance}/adapter/gowa`);
for (const name of serviceSecrets) {
  ensure(`secrets/${instance}/${name}`, randomBytes(32).toString('hex') + '\n');
}
for (const key of [...providers, ...optionalKeys]) ensure(`secrets/${instance}/${key}`, '');
ensure('.env.' + instance, template);
console.info(
  webhookPort
    ? `Created the ${mode} instance ${instance}.`
    : `Prepared private ${instance} directories and configuration. Existing values were preserved.`,
);

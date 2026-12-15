import { randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));
process.umask(0o077);
const mode = process.argv[2] ?? 'demo';
if (!['live', 'demo'].includes(mode)) throw new Error('Choose demo or live.');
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

for (const base of ['data', 'secrets']) {
  ensure(base);
  ensure(base + '/' + mode);
}
for (const dir of [
  'core',
  'gate',
  'adapter',
  'audit',
  'ipc',
  'ipc/core',
  'ipc/adapter',
  'ipc/gate-core',
  'ipc/gate-adapter',
]) {
  ensure(`data/${mode}/${dir}`);
}
for (const name of [
  'core',
  'adapter',
  'gate-core',
  'gate-adapter',
  'import',
  'members',
  'operator',
]) {
  ensure(`secrets/${mode}/${name}`, randomBytes(32).toString('hex') + '\n');
}
for (const provider of ['anthropic', 'openai']) ensure(`secrets/${mode}/${provider}`, '');
const template = readFileSync('.env.example', 'utf8')
  .replace('MODE=demo', 'MODE=' + mode)
  .replace('RUN_AS=1000:1000', `RUN_AS=${uid}:${gid}`)
  .replace('GATE_NETWORK=none', mode === 'live' ? 'GATE_NETWORK=bridge' : 'GATE_NETWORK=none')
  .replace('VIEWER_PORT=4663', mode === 'live' ? 'VIEWER_PORT=4664' : 'VIEWER_PORT=4663');
ensure('.env.' + mode, template);
console.info(
  'Prepared private ' + mode + ' directories and configuration. Existing values were preserved.',
);

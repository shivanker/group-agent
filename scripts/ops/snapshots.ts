import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  accessSync,
  closeSync,
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  statfsSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { parseEnv } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { OperatorError } from './args.ts';
import { ipc, modeOf, persistent, providers, serviceSecrets, validInstance } from './layout.ts';
import { privateDirectory } from './lock.ts';

const maxManifest = 4 * 1024 * 1024;

function requirePrivate(path: string, directory: boolean) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (
    !stat ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o077 ||
    (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)
  )
    throw new OperatorError(
      'Missing or unsafe backup contents. Use private, locally owned directories and regular files without links.',
    );
  return stat;
}

// Walk fixed roots, never paths supplied by the manifest. Keep empty
// directories, SQLite sidecars and nested adapter state. Skip all IPC.
function walk(
  root: string,
  instance: string,
  entry: (name: string, dir: boolean, size: number) => void,
) {
  function visit(name: string, dir: boolean, children?: string[]) {
    const source = join(root, name);
    const stat = requirePrivate(source, dir);
    entry(name, dir, stat.size);
    if (dir)
      for (const child of children ?? readdirSync(source).sort()) {
        const path = join(name, child);
        visit(path, lstatSync(join(root, path)).isDirectory());
      }
  }
  visit('.env.' + instance, false);
  for (const name of ['data', 'secrets']) {
    requirePrivate(join(root, name), true);
    requirePrivate(join(root, name, instance), true);
  }
  for (const dir of persistent) requirePrivate(join(root, 'data', instance, dir), true);
  visit('data/' + instance, true, persistent);
  for (const key of [...serviceSecrets, ...providers])
    requirePrivate(join(root, 'secrets', instance, key), false);
  visit('secrets/' + instance, true);
  const env = parseEnv(readFileSync(join(root, '.env.' + instance), 'utf8'));
  if (env.MODE !== modeOf(instance))
    throw new OperatorError('The settings belong to a different mode.');
}

// A running SQLite database can change under us. Only check metadata here.
// The real copy and verification happen after shutdown under the service locks.
export function preflightBackup(instance: string) {
  privateDirectory('private/backups');
  accessSync('private/backups', constants.W_OK);
  const { bsize, bavail } = statfsSync('private/backups');
  let blocks = 0;
  walk('.', instance, (_name, _dir, size) => {
    blocks += Math.max(1, Math.ceil(size / bsize));
  });
  if (blocks >= bavail)
    throw new OperatorError(
      'Insufficient space for an offline backup. Free space before updating.',
    );
}

function inventory(root: string, instance: string, target?: string) {
  const entries: [string, string][] = [];
  const chunk = Buffer.allocUnsafe(1024 * 1024);
  if (target)
    for (const name of ['data', 'secrets']) mkdirSync(join(target, name), { mode: 0o700 });
  walk(root, instance, (name, dir) => {
    if (dir) {
      if (target) mkdirSync(join(target, name), { mode: 0o700 });
      entries.push([name, 'directory']);
      return;
    }
    const source = join(root, name);
    const hash = createHash('sha256');
    const fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      let n;
      while ((n = readSync(fd, chunk)) > 0) hash.update(chunk.subarray(0, n));
    } finally {
      closeSync(fd);
    }
    entries.push([name, hash.digest('hex')]);
    if (target) {
      const file = join(target, name);
      copyFileSync(source, file, constants.COPYFILE_EXCL);
      chmodSync(file, 0o600);
    }
  });
  return entries;
}

function hasState(root: string, instance: string) {
  const live = join(root, 'data', instance);
  if (!lstatSync(live, { throwIfNoEntry: false })) return false;
  requirePrivate(join(root, 'data'), true);
  requirePrivate(live, true);
  let found = false;
  for (const dir of persistent) {
    const path = join(live, dir);
    if (!lstatSync(path, { throwIfNoEntry: false })) continue;
    requirePrivate(path, true);
    if (readdirSync(path).length) found = true;
  }
  return found;
}

// Compare the configured group with each independent binding. The current
// installation is read-only. A staged copy may need SQLite journal recovery.
function checkGroup(root: string, instance: string, group: string | undefined, readOnly: boolean) {
  if (!hasState(root, instance)) return;
  const mismatch = new OperatorError(
    'Cannot verify the stored group. Check GROUP_ID and the private databases, or use a fresh checkout.',
  );
  if (!group || group.length > 256 || !/^(?:\d+(?:-\d+)?@g\.us|\d+@s\.whatsapp\.net)$/.test(group))
    throw mismatch;
  const bindings = [
    ['core/memory.sqlite', 'SELECT group_id AS value FROM config', group],
    [
      'gate/sources.sqlite',
      'SELECT groupKey AS value FROM identity',
      createHash('sha256').update(group).digest('hex'),
    ],
    ['adapter/whatsapp/state.sqlite', 'SELECT group_id AS value FROM account', group],
    ['adapter/gowa/state.sqlite', 'SELECT group_id AS value FROM account', group],
  ] as const;
  for (const [name, query, expected] of bindings) {
    const path = join(root, 'data', instance, name);
    if (!lstatSync(path, { throwIfNoEntry: false })) continue;
    requirePrivate(dirname(path), true);
    requirePrivate(path, false);
    try {
      const db = new DatabaseSync(path, { readOnly });
      try {
        db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
        if (db.prepare(query).get()?.value !== expected) throw mismatch;
      } finally {
        db.close();
      }
    } catch {
      throw mismatch;
    }
  }
}

function verify(path: string, instance: string, target?: string) {
  requirePrivate(path, true);
  const file = join(path, 'manifest.json');
  if (requirePrivate(file, false).size > maxManifest) throw new OperatorError('Invalid manifest.');
  const invalid = new OperatorError(
    'Backup verification failed. Check the instance, manifest and original files.',
  );
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw invalid;
  }
  if (
    manifest?.version !== 1 ||
    manifest.mode !== instance ||
    typeof manifest.created !== 'string' ||
    !Number.isFinite(Date.parse(manifest.created))
  )
    throw invalid;
  if (JSON.stringify(manifest.entries) !== JSON.stringify(inventory(path, instance, target)))
    throw invalid;
  if (target && JSON.stringify(manifest.entries) !== JSON.stringify(inventory(target, instance)))
    throw invalid;
  return new Date(manifest.created).toISOString();
}

function newPath(instance: string, requested?: string) {
  if (!requested) {
    privateDirectory('private/backups');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    return resolve('private/backups', instance + '-' + stamp + '-' + randomUUID().slice(0, 8));
  }
  const path = join(realpathSync(dirname(requested)), basename(requested));
  if (path.startsWith(process.cwd() + sep) && !path.startsWith(resolve('private') + sep))
    throw new OperatorError('Keep backups outside this checkout or under private/.');
  const name = basename(path);
  if (
    dirname(path) === resolve('private') &&
    ((name.startsWith('restore-') && validInstance(name.slice(8))) ||
      (name.endsWith('.lock') && validInstance(name.slice(0, -5))))
  )
    throw new OperatorError(
      'Choose a different backup destination. This path is reserved for the operator CLI.',
    );
  return path;
}

export function backup(instance: string, requested?: string) {
  const path = newPath(instance, requested);
  if (lstatSync(path, { throwIfNoEntry: false }))
    throw new OperatorError('Use a new backup directory. The destination already exists.');
  mkdirSync(path, { mode: 0o700 });
  try {
    let entries = inventory('.', instance, path);
    if (modeOf(instance) === 'live') {
      // If the cold copy includes sidecars, verify it before allowing SQLite
      // to recover its journal, then record the recovered files.
      const sidecars = entries.some(([name]) => /-(?:journal|wal|shm)$/.test(name));
      if (sidecars && JSON.stringify(entries) !== JSON.stringify(inventory(path, instance)))
        throw new OperatorError('Copy verification failed.');
      const env = parseEnv(readFileSync(join(path, '.env.' + instance), 'utf8'));
      checkGroup(path, instance, env.GROUP_ID, false);
      if (sidecars) entries = inventory(path, instance);
    }
    // `mode` names the instance. It was live or demo before named instances.
    const manifest = { version: 1, mode: instance, created: new Date().toISOString(), entries };
    const json = JSON.stringify(manifest, null, 2) + '\n';
    if (Buffer.byteLength(json) > maxManifest)
      throw new OperatorError('Too many files for a restorable backup. Check storage contents.');
    writeFileSync(join(path, 'manifest.json'), json, {
      mode: 0o600,
      flag: 'wx',
      flush: true,
    });
    verify(path, instance);
    return path;
  } catch (error) {
    rmSync(path, { recursive: true, force: true });
    throw error;
  }
}

export function restore(instance: string, path: string, commit: boolean) {
  const mode = modeOf(instance);
  const stage = commit ? mkdtempSync('private/staging-') : undefined;
  const marker = 'private/restore-' + instance;
  const moves: [string, string][] = [];
  const move = (from: string, to: string) => {
    renameSync(from, to);
    moves.push([from, to]);
  };
  let previous: string | undefined;
  try {
    const created = verify(path, instance, stage);

    const file = '.env.' + instance;
    const current = lstatSync(file, { throwIfNoEntry: false });
    if (current) requirePrivate(file, false);
    const before = current ? parseEnv(readFileSync(file, 'utf8')) : undefined;
    const after = parseEnv(readFileSync(join(stage ?? path, file), 'utf8'));
    if (
      (before && before.MODE !== mode) ||
      (mode === 'live' &&
        ((before?.GROUP_ID && before.GROUP_ID !== after.GROUP_ID) ||
          (!before?.GROUP_ID && hasState('.', instance))))
    )
      throw new OperatorError(
        'The backup belongs to another group or the current group is unknown. Check the configuration or use a separate checkout.',
      );

    if (!stage) return { created };
    if (mode === 'live') {
      checkGroup('.', instance, before?.GROUP_ID, true);
      checkGroup(stage, instance, after.GROUP_ID, false);
    }
    for (const dir of ipc) mkdirSync(join(stage, 'data', instance, dir), { mode: 0o700 });
    for (const dir of ['data', 'secrets']) privateDirectory(dir);
    const paths = ['data/' + instance, 'secrets/' + instance, file];
    const old = paths.filter((name) => lstatSync(name, { throwIfNoEntry: false }));
    if (old.length) {
      previous = mkdtempSync('private/previous-' + instance + '-');
      for (const dir of ['data', 'secrets']) mkdirSync(join(previous, dir), { mode: 0o700 });
      for (const name of old) requirePrivate(name, name !== file);
    }
    // If the process dies between renames, future launches refuse mixed state.
    writeFileSync(marker, JSON.stringify({ stage, previous, paths }) + '\n', {
      mode: 0o600,
      flag: 'wx',
      flush: true,
    });
    try {
      for (const name of old) move(name, join(previous!, name));
      for (const name of paths) move(join(stage, name), name);
      unlinkSync(marker);
    } catch (error) {
      for (const [from, to] of moves.reverse()) renameSync(to, from);
      unlinkSync(marker);
      throw error;
    }
    return { created, previous };
  } finally {
    if (stage && !lstatSync(marker, { throwIfNoEntry: false }))
      rmSync(stage, { recursive: true, force: true });
  }
}

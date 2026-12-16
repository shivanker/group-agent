import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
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
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { parseEnv } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { OperatorError } from './args.ts';
import type { Mode } from './config.ts';
import { ipc, persistent, providers, serviceSecrets } from './layout.ts';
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

// Walk a fixed set of roots. A manifest never supplies filesystem paths.
// Include empty directories, sidecars and nested adapter state. Hash large
// databases in chunks so that backups do not depend on their size fitting RAM.
function inventory(root: string, mode: Mode, target?: string) {
  const entries: [string, string][] = [];
  const chunk = Buffer.allocUnsafe(1024 * 1024);
  function visit(name: string, dir: boolean, children?: string[]) {
    const source = join(root, name);
    requirePrivate(source, dir);
    if (dir) {
      if (target) mkdirSync(join(target, name), { mode: 0o700 });
      entries.push([name, 'directory']);
      for (const child of children ?? readdirSync(source).sort()) {
        const path = join(name, child);
        visit(path, lstatSync(join(root, path)).isDirectory());
      }
      return;
    }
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
  }

  visit('.env.' + mode, false);
  for (const name of ['data', 'secrets']) {
    requirePrivate(join(root, name), true);
    requirePrivate(join(root, name, mode), true);
    if (target) mkdirSync(join(target, name), { mode: 0o700 });
  }
  for (const dir of persistent) requirePrivate(join(root, 'data', mode, dir), true);
  visit('data/' + mode, true, persistent);
  for (const key of [...serviceSecrets, ...providers])
    requirePrivate(join(root, 'secrets', mode, key), false);
  visit('secrets/' + mode, true);
  const env = parseEnv(readFileSync(join(root, '.env.' + mode), 'utf8'));
  if (env.MODE !== mode) throw new OperatorError('The settings belong to a different mode.');
  return entries;
}

function hasState(root: string) {
  const live = join(root, 'data/live');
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
function checkGroup(root: string, group: string | undefined, readOnly: boolean) {
  if (!hasState(root)) return;
  const mismatch = new OperatorError(
    'Cannot verify the stored group. Check GROUP_ID and the private databases, or use a fresh checkout.',
  );
  if (!group || group.length > 256 || !/^\d+(?:-\d+)?@g\.us$/.test(group)) throw mismatch;
  const bindings = [
    ['core/memory.sqlite', 'SELECT group_id AS value FROM config', group],
    [
      'gate/sources.sqlite',
      'SELECT groupKey AS value FROM identity',
      createHash('sha256').update(group).digest('hex'),
    ],
    ['adapter/whatsapp/state.sqlite', 'SELECT group_id AS value FROM account', group],
  ] as const;
  for (const [name, query, expected] of bindings) {
    const path = join(root, 'data/live', name);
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

function verify(path: string, mode: Mode, target?: string) {
  requirePrivate(path, true);
  const file = join(path, 'manifest.json');
  if (requirePrivate(file, false).size > maxManifest) throw new OperatorError('Invalid manifest.');
  const invalid = new OperatorError(
    'Backup verification failed. Check the mode, manifest and original files.',
  );
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw invalid;
  }
  if (
    manifest?.version !== 1 ||
    manifest.mode !== mode ||
    typeof manifest.created !== 'string' ||
    !Number.isFinite(Date.parse(manifest.created))
  )
    throw invalid;
  if (JSON.stringify(manifest.entries) !== JSON.stringify(inventory(path, mode, target)))
    throw invalid;
  if (target && JSON.stringify(manifest.entries) !== JSON.stringify(inventory(target, mode)))
    throw invalid;
  return new Date(manifest.created).toISOString();
}

function newPath(mode: Mode, requested?: string) {
  if (!requested) {
    privateDirectory('private/backups');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    return resolve('private/backups', mode + '-' + stamp + '-' + randomUUID().slice(0, 8));
  }
  const path = join(realpathSync(dirname(requested)), basename(requested));
  if (path.startsWith(process.cwd() + sep) && !path.startsWith(resolve('private') + sep))
    throw new OperatorError('Keep backups outside this checkout or under private/.');
  return path;
}

export function backup(mode: Mode, requested?: string) {
  const path = newPath(mode, requested);
  if (lstatSync(path, { throwIfNoEntry: false }))
    throw new OperatorError('Use a new backup directory. The destination already exists.');
  mkdirSync(path, { mode: 0o700 });
  try {
    let entries = inventory('.', mode, path);
    if (JSON.stringify(entries) !== JSON.stringify(inventory(path, mode)))
      throw new OperatorError('Copy verification failed.');
    if (mode === 'live') {
      checkGroup(path, parseEnv(readFileSync(join(path, '.env.live'), 'utf8')).GROUP_ID, false);
      // Recovery can change the database and remove SQLite sidecars in the copy.
      if (entries.some(([name]) => /-(?:journal|wal|shm)$/.test(name)))
        entries = inventory(path, mode);
    }
    const manifest = { version: 1, mode, created: new Date().toISOString(), entries };
    const json = JSON.stringify(manifest, null, 2) + '\n';
    if (Buffer.byteLength(json) > maxManifest)
      throw new OperatorError('Too many files for a restorable backup. Check storage contents.');
    writeFileSync(join(path, 'manifest.json'), json, {
      mode: 0o600,
      flag: 'wx',
      flush: true,
    });
    return path;
  } catch (error) {
    rmSync(path, { recursive: true, force: true });
    throw error;
  }
}

export function restore(mode: Mode, path: string, commit: boolean) {
  const stage = commit ? mkdtempSync('private/staging-') : undefined;
  const marker = 'private/restore-' + mode;
  const moves: [string, string][] = [];
  const move = (from: string, to: string) => {
    renameSync(from, to);
    moves.push([from, to]);
  };
  let previous: string | undefined;
  try {
    const created = verify(path, mode, stage);

    const file = '.env.' + mode;
    const current = lstatSync(file, { throwIfNoEntry: false });
    if (current) requirePrivate(file, false);
    const before = current ? parseEnv(readFileSync(file, 'utf8')) : undefined;
    const after = parseEnv(readFileSync(join(stage ?? path, file), 'utf8'));
    if (
      (before && before.MODE !== mode) ||
      (mode === 'live' &&
        ((before?.GROUP_ID && before.GROUP_ID !== after.GROUP_ID) ||
          (!before?.GROUP_ID && hasState('.'))))
    )
      throw new OperatorError(
        'The backup belongs to another group or the current group is unknown. Check the configuration or use a separate checkout.',
      );

    if (!stage) return { created };
    if (mode === 'live') {
      checkGroup('.', before?.GROUP_ID, true);
      checkGroup(stage, after.GROUP_ID, false);
    }
    for (const dir of ipc) mkdirSync(join(stage, 'data', mode, dir), { mode: 0o700 });
    for (const dir of ['data', 'secrets']) privateDirectory(dir);
    const paths = ['data/' + mode, 'secrets/' + mode, file];
    const old = paths.filter((name) => lstatSync(name, { throwIfNoEntry: false }));
    if (old.length) {
      previous = mkdtempSync('private/previous-' + mode + '-');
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

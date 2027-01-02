import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Memory } from '../../src/core/memory/index.ts';
import { Sources } from '../../src/gate/sources.ts';
import { acquire } from '../../scripts/ops/lock.ts';
import { backup, restore } from '../../scripts/ops/snapshots.ts';

const skip = !process.getuid?.() || !process.getgid?.() ? 'Requires an unprivileged user' : false;
const db = 'data/live/core/fixture.bin';
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'snapshot-'));
  const cwd = process.cwd();
  process.chdir(root);
  t.after(() => {
    process.chdir(cwd);
    rmSync(root, { force: true, recursive: true });
  });
  for (const file of [
    '.env.example',
    'package.json',
    'scripts/setup.ts',
    'scripts/ops/layout.ts',
    'scripts/ops/instances.ts',
  ]) {
    mkdirSync(dirname(file), { recursive: true });
    copyFileSync(new URL('../../' + file, import.meta.url), file);
  }
  for (const mode of ['live', 'demo']) execFileSync(process.execPath, ['scripts/setup.ts', mode]);
  acquire('live').close();
  const env = readFileSync('.env.live', 'utf8').replace('GROUP_ID=', 'GROUP_ID=111@g.us');
  writeFileSync('.env.live', env);
  writeFileSync(db, Buffer.alloc(1024 * 1024 + 7, 12), { mode: 0o600 });
  writeFileSync('data/live/ipc/core/stale', 'ignore');
  writeFileSync('data/live/audit/requests.sqlite-wal', 'journal', { mode: 0o600 });
  writeFileSync('secrets/live/openai', 'synthetic');
  return { env, root };
}

test(
  'verified private copy keeps SQLite sidecars, configuration and keys, restores without stale IPC',
  { skip },
  (t) => {
    fixture(t);
    const snapshot = backup('live');
    assert.equal(lstatSync(snapshot).mode & 0o777, 0o700);
    assert.equal(lstatSync(join(snapshot, db)).mode & 0o777, 0o600);
    assert(!existsSync(join(snapshot, 'data/live/ipc')));
    assert(!existsSync(join(snapshot, 'secrets/demo')));
    assert.throws(() => backup('live', snapshot), /already exists/);
    assert.throws(() => backup('live', './src-backup'), /outside/);
    assert.throws(() => backup('live', 'private/restore-demo'), /reserved/);
    assert.throws(() => backup('demo', 'private/live.lock'), /reserved/);
    writeFileSync(db, 'new');
    writeFileSync('secrets/live/openai', 'newkey');
    const preview = restore('live', snapshot, false);
    assert.equal(readFileSync(db, 'utf8'), 'new');
    const { created, previous } = restore('live', snapshot, true);
    assert.equal(created, preview.created);
    assert(previous);
    assert.equal(readFileSync(join(previous, db), 'utf8'), 'new');
    assert.equal(readFileSync(join(previous, 'secrets/live/openai'), 'utf8'), 'newkey');
    assert.equal(readFileSync('secrets/live/openai', 'utf8'), 'synthetic');
    assert.deepEqual(readFileSync(db), Buffer.alloc(1024 * 1024 + 7, 12));
    assert.equal(readFileSync('data/live/audit/requests.sqlite-wal', 'utf8'), 'journal');
    assert.deepEqual(readdirSync('data/live/ipc/core'), []);
    assert(existsSync('data/demo/core'));
    assert(!existsSync('private/restore-live'));
  },
);

test(
  'restore to a fresh checkout recreates private storage without pre-existing settings',
  { skip },
  (t) => {
    fixture(t);
    const snapshot = backup('live');
    for (const name of ['data', 'secrets', '.env.live'])
      rmSync(name, { recursive: true, force: true });
    assert.equal(restore('live', snapshot, true).previous, undefined);
    assert(existsSync('data/live/ipc/gate-adapter'));
    assert.equal(readFileSync('secrets/live/openai', 'utf8'), 'synthetic');
  },
);

test('damaged, redirected and cross-group backups cannot replace existing state', { skip }, (t) => {
  const { env } = fixture(t);
  const snapshot = backup('live');
  assert.throws(() => restore('demo', snapshot, true), /verification failed/);
  writeFileSync('.env.live', env.replace('111', '222'));
  for (const commit of [false, true])
    assert.throws(() => restore('live', snapshot, commit), /another group/);
  writeFileSync('.env.live', env);
  writeFileSync(db, 'unchanged');
  writeFileSync(join(snapshot, db), 'corrupt');
  assert.throws(() => restore('live', snapshot, true), /verification failed/);
  rmSync(join(snapshot, db));
  symlinkSync(join(snapshot, 'secrets/live/openai'), join(snapshot, db));
  assert.throws(() => restore('live', snapshot, true), /unsafe/);
  symlinkSync('/nonexistent', 'data/live/gate/link');
  assert.throws(() => backup('live'), /unsafe/);
  assert.equal(readFileSync(db, 'utf8'), 'unchanged');
  assert.deepEqual(readdirSync('private/backups'), [snapshot.split('/').at(-1)]);
});

test(
  'a failed swap rolls every earlier rename back and an interrupted restore blocks launch',
  { skip },
  (t) => {
    fixture(t);
    const snapshot = backup('live');
    writeFileSync(db, 'later');
    const original = fs.renameSync;
    let moves = 0;
    const mock = t.mock.method(fs, 'renameSync', (...args: Parameters<typeof original>) => {
      if (++moves === 5) throw new Error('simulated rename failure');
      original(...args);
    });
    syncBuiltinESMExports();
    try {
      assert.throws(() => restore('live', snapshot, true), /simulated rename failure/);
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(readFileSync(db, 'utf8'), 'later');
    assert.equal(readFileSync('secrets/live/openai', 'utf8'), 'synthetic');
    assert(existsSync('.env.live'));
    assert(!existsSync('private/restore-live'));
    writeFileSync('private/restore-live', '{}');
    assert.throws(() => acquire('live'), /interrupted/);
    acquire('demo').close();
  },
);

test(
  'blank or missing group settings do not turn an existing deployment into a fresh checkout',
  { skip },
  (t) => {
    const { env } = fixture(t);
    const snapshot = backup('live');
    writeFileSync('.env.live', env.replace('111@g.us', ''));
    for (const commit of [false, true])
      assert.throws(() => restore('live', snapshot, commit), /group/);
    rmSync('.env.live');
    assert.throws(() => restore('live', snapshot, true), /group/);
    assert(existsSync(db));
  },
);

test(
  'the stored group is authoritative even when the local environment has been edited',
  { skip },
  (t) => {
    fixture(t);
    const snapshot = backup('live');
    const path = 'data/live/core/memory.sqlite';
    writeFileSync(path, '', { mode: 0o600 });
    const memory = new DatabaseSync(path);
    memory.exec("CREATE TABLE config (group_id TEXT); INSERT INTO config VALUES ('222@g.us')");
    memory.close();
    assert.throws(() => restore('live', snapshot, true), /group/);
    assert(existsSync(path));
    assert(!existsSync('private/restore-live'));
    assert.throws(() => backup('live'), /group/);
  },
);

test('checks the group in core, gate and both adapter stores before swapping', { skip }, (t) => {
  fixture(t);
  const groupId = '111@g.us';
  const old = process.umask(0o077);
  t.after(() => {
    process.umask(old);
  });
  new Memory({
    dataDir: 'data/live/core',
    groupId,
    embeddings: false,
    fetchImportedLinks: false,
  }).close();
  new Sources('data/live/gate/sources.sqlite', groupId).close();
  const adapters = ['whatsapp', 'gowa'].map((name) => `data/live/adapter/${name}/state.sqlite`);
  for (const adapter of adapters) {
    mkdirSync(dirname(adapter));
    const db = new DatabaseSync(adapter);
    db.exec("CREATE TABLE account (group_id TEXT); INSERT INTO account VALUES('111@g.us')");
    db.close();
  }
  const copy = backup('live');
  assert(restore('live', copy, true).previous);
  for (const adapter of adapters) {
    const other = new DatabaseSync(adapter);
    other.exec("UPDATE account SET group_id='222@g.us'");
    other.close();
    assert.throws(() => backup('live'), /group/);
    assert.throws(() => restore('live', copy, true), /group/);
    copyFileSync(join(copy, adapter), adapter);
  }
});

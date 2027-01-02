import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parseEnv } from 'node:util';

// Exercise the real entry point, but never against the operator's checkout.
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'agent-setup-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = (relative: string) => join(root, relative);
  mkdirSync(path('scripts/ops'), { recursive: true });
  for (const file of [
    'scripts/setup.ts',
    'scripts/ops/layout.ts',
    'scripts/ops/instances.ts',
    '.env.example',
    'package.json',
  ]) {
    copyFileSync(new URL('../../' + file, import.meta.url), path(file));
  }
  const run = (...args: string[]) =>
    execFileSync(process.execPath, [path('scripts/setup.ts'), ...args], {
      cwd: root,
      stdio: 'pipe',
      encoding: 'utf8',
    });
  const read = (file: string) => readFileSync(path(file), 'utf8');
  return { path, read, run };
}

const skip =
  !process.getuid?.() || !process.getgid?.() ? 'Setup requires a non-root Linux user' : false;

test('demo and live setup isolate identities, state and service credentials', { skip }, (t) => {
  const { path, read, run } = fixture(t);
  for (const name of ['Live', 'example', '1st', 'a/b', 'x'.repeat(25)])
    assert.throws(() => run(name), /Choose demo, live or a lowercase instance name/);
  assert.throws(() => run('unsupported'), /with a viewer port and a webhook port/);
  assert.throws(() => run('live', '4670', '3020'), /only to create a named instance/);
  run('demo');
  run('live');
  const credentials = new Set<string>();
  for (const mode of ['demo', 'live']) {
    const env = parseEnv(read('.env.' + mode));
    assert.equal(env.MODE, mode);
    assert.equal(env.RUN_AS, process.getuid!() + ':' + process.getgid!());
    assert.equal(env.GATE_NETWORK, mode === 'demo' ? 'none' : 'bridge');
    assert.equal(env.VIEWER_PORT, mode === 'demo' ? '4663' : '4664');
    assert.equal(env.VIEWER_SERVE_ORIGIN, '');
    assert.equal(env.GROUP_ID, '');
    assert.equal(env.FETCH_IMPORTED_LINKS, 'false');
    assert.equal(env.WEB_SEARCH, 'false');
    assert.deepEqual([env.SCHEDULES, env.TIMEZONE], ['false', 'UTC']);
    for (const dir of ['core', 'audit', 'gate', 'adapter', 'ipc/gate-core', 'ipc/gate-adapter']) {
      assert.equal(statSync(path('data/' + mode + '/' + dir)).mode & 0o777, 0o700);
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
      const file = 'secrets/' + mode + '/' + name;
      assert.equal(statSync(path(file)).mode & 0o777, 0o600);
      const value = read(file).trim();
      assert.match(value, /^[0-9a-f]{64}$/);
      assert.equal(credentials.has(value), false);
      credentials.add(value);
    }
    for (const provider of ['openai', 'anthropic', 'github', 'tool-permit'])
      assert.equal(read('secrets/' + mode + '/' + provider), '');
  }
});

test(
  'rerunning setup fixes permissions and preserves operator settings and keys',
  { skip },
  (t) => {
    const { path, read, run } = fixture(t);
    run('live');
    const service = read('secrets/live/core');
    const settings = read('.env.live').replace('GROUP_ID=', 'GROUP_ID=123456@g.us');
    writeFileSync(path('.env.live'), settings);
    writeFileSync(path('secrets/live/openai'), 'synthetic-value\n');
    chmodSync(path('.env.live'), 0o644);
    chmodSync(path('secrets/live'), 0o755);
    chmodSync(path('secrets/live/openai'), 0o644);
    assert.doesNotMatch(run('live'), /synthetic-value|123456@g\.us/);
    assert.equal(read('.env.live'), settings);
    assert.equal(read('secrets/live/core'), service);
    assert.equal(read('secrets/live/openai'), 'synthetic-value\n');
    assert.equal(statSync(path('secrets/live')).mode & 0o777, 0o700);
    for (const file of ['.env.live', 'secrets/live/openai']) {
      assert.equal(statSync(path(file)).mode & 0o777, 0o600);
    }
  },
);

test('setup refuses redirected storage and shared credential files', { skip }, (t) => {
  const { path, read, run } = fixture(t);
  mkdirSync(path('other'));
  symlinkSync(path('other'), path('data'));
  assert.throws(() => run('live'), /Unsafe path/);
  rmSync(path('data'));
  run('live');
  const member = read('secrets/live/members');
  linkSync(path('secrets/live/members'), path('other/copy'));
  assert.throws(() => run('live'), /Unsafe path/);
  assert.equal(read('other/copy'), member);
});

test(
  'a named instance gets its own settings, state, keys and ports and is never overwritten',
  { skip },
  (t) => {
    const { path, read, run } = fixture(t);
    run('live');
    writeFileSync(
      path('.env.live'),
      read('.env.live').replace('WHATSAPP_TRANSPORT=baileys', 'WHATSAPP_TRANSPORT=gowa'),
    );
    const live = read('.env.live');
    const liveKey = read('secrets/live/core');
    // The live viewer, the live GOWA webhook and a port used twice are all refused.
    for (const [viewer, webhook, message] of [
      ['4664', '3020', /VIEWER_PORT 4664 in \.env\.t-two is also used by the instance live/],
      ['4670', '3012', /GOWA_WEBHOOK_PORT 3012 in \.env\.t-two is also used by the instance live/],
      ['4670', '4670', /different ports/],
    ] as const) {
      assert.throws(() => run('t-two', viewer, webhook), message);
      assert.throws(() => statSync(path('data/t-two')), /ENOENT/);
    }
    assert.match(run('t-two', '4670', '3020'), /Created the live instance t-two/);
    const env = parseEnv(read('.env.t-two'));
    assert.deepEqual(
      [env.MODE, env.GATE_NETWORK, env.VIEWER_PORT, env.GOWA_WEBHOOK_PORT, env.GOWA_ENV_FILE],
      ['live', 'bridge', '4670', '3020', ''],
    );
    // Named in its own file, so Compose run by hand cannot fall back to live's storage.
    assert.equal(env.INSTANCE, 't-two');
    assert.equal(parseEnv(live).INSTANCE, undefined);
    assert.equal(statSync(path('data/t-two/adapter/gowa')).mode & 0o777, 0o700);
    assert.notEqual(read('secrets/t-two/core'), liveKey);
    assert.equal(read('.env.live'), live);
    assert.equal(read('secrets/live/core'), liveKey);
    // A second instance may not take t-two's ports either.
    assert.throws(() => run('t-three', '4670', '3021'), /used by the instance t-two/);
    // Creating again refuses, even if only one of its paths is left. Repair keeps values.
    const settings = read('.env.t-two');
    assert.throws(() => run('t-two', '4671', '3021'), /already exists/);
    assert.equal(read('.env.t-two'), settings);
    run('t-two');
    assert.equal(read('.env.t-two'), settings);
    rmSync(path('.env.t-two'));
    assert.throws(() => run('t-two', '4671', '3021'), /already exists/);
    assert.throws(() => run('t-two'), /with a viewer port/);
  },
);

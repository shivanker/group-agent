import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { lockFile } from '../../src/shared/lock.ts';

const skip = !process.getuid?.() || !process.getgid?.() ? 'Requires an unprivileged user' : false;
const base = ['core', 'gate', 'viewer'];

// Copy only the host files into a checkout with no node_modules. Record CLI
// invocations through a fake local Docker binary. No actual WhatsApp session.
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'ops-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = join(root, 'app');
  const path = (name: string) => join(app, name);
  const ops = new URL('../../scripts/ops/', import.meta.url);
  for (const name of [
    'agent',
    'package.json',
    '.env.example',
    'scripts/agent.ts',
    'scripts/setup.ts',
    'deploy/group-agent-gowa.service',
    ...readdirSync(ops)
      .filter((f) => f.endsWith('.ts'))
      .map((f) => 'scripts/ops/' + f),
    'src/shared/rpc.ts',
    'src/shared/lock.ts',
    'src/shared/operator.ts',
  ]) {
    mkdirSync(dirname(path(name)), { recursive: true });
    copyFileSync(new URL('../../' + name, import.meta.url), path(name));
  }
  writeFileSync(
    join(root, 'docker'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const args=process.argv.slice(2);
if(args[0]==='ps'){
  fs.appendFileSync('projects',args[args.indexOf('--filter')+1]+'\\n');
  if(args.some(a=>a.startsWith('volume='))&&fs.existsSync('mounted'))console.log('other-project');
  for(const service of JSON.parse(fs.readFileSync('running','utf8'))) console.log(JSON.stringify([process.cwd(),service,'running','Up (healthy)',service==='pair'?'True':'False','1'.repeat(64),'healthy']));
  if(fs.existsSync('exited'))console.log(JSON.stringify([process.cwd(),'import','exited','Exited','True','2'.repeat(64),'none']));
} else if(args[0]==='rm'&&args.length===2&&args[1]==='2'.repeat(64))fs.unlinkSync('exited');
else if(args[0]==='info')console.log('[]');
else if (args[0]==='compose') {
  if (args.includes('run') && args.includes('import'))fs.writeFileSync('received',fs.readFileSync(0));
  fs.appendFileSync('commands',JSON.stringify(args)+'\\n');
  if(args.includes('build') && fs.existsSync('fail-build'))process.exit(23);
  if(args.includes('down')&&!fs.existsSync('remain'))fs.writeFileSync('running','[]');
} else process.exit(1);
`,
    { mode: 0o700 },
  );
  function running(...services: string[]) {
    writeFileSync(path('running'), JSON.stringify(services));
  }
  running();
  const run = (args: string[], status = 0, input?: string) => {
    writeFileSync(path('commands'), '');
    const result = spawnSync(path('agent'), args, {
      env: {
        PATH: root + ':' + process.env.PATH,
        MODE: 'demo',
        COMPOSE_PROFILES: 'tools,baileys',
      },
      cwd: root,
      encoding: 'utf8',
      input,
    });
    const output = result.stdout + result.stderr;
    assert.equal(result.status, status, output);
    const lines = readFileSync(path('commands'), 'utf8').trim();
    assert.doesNotMatch(output + lines, /123456@g\.us|PRIVATE_EXPORT|SYNTHETIC_KEY/);
    return {
      output,
      calls: lines ? lines.split('\n').map((line) => JSON.parse(line) as string[]) : [],
    };
  };
  function configure(transport = 'baileys') {
    run(['setup']);
    writeFileSync(
      path('.env.live'),
      readFileSync(path('.env.live'), 'utf8')
        .replace('GROUP_ID=', 'GROUP_ID=123456@g.us')
        .replace('WHATSAPP_TRANSPORT=baileys', 'WHATSAPP_TRANSPORT=' + transport),
    );
    writeFileSync(path('secrets/live/openai'), 'SYNTHETIC_KEY');
  }
  return { root, run, path, configure, running };
}

test(
  'GOWA starts only the base services and refuses conflicting Baileys operations',
  { skip },
  (t) => {
    const { configure, run, running } = fixture(t);
    configure('gowa');
    const doctor = run(['doctor']);
    assert.match(run(['status']).output, /GOWA receiver unavailable/);
    assert.match(doctor.output, /group-agent-gowa/);
    assert.doesNotMatch(doctor.output, /pair|baileys/i);
    const start = run(['start']);
    assert.match(start.output, /group-agent-gowa/);
    assert.deepEqual(start.calls[0]?.slice(-3), ['gate', 'core', 'viewer']);
    assert(!start.calls.flat().includes('baileys'));
    running(...base);
    assert.match(run(['pair'], 1).output, /only for Baileys/);
    running(...base, 'baileys');
    for (const command of ['start', 'restart', 'update', 'doctor']) {
      const { calls, output } = run([command], 1);
      assert.match(output, /Baileys is still active/);
      assert(!calls.flat().some((arg) => ['up', 'down', 'build'].includes(arg)));
    }
    assert.equal(run(['stop']).calls[0]?.at(-1), 'down');
  },
);

test(
  'GOWA blocks update before shutdown while intake is running but allows stop',
  { skip },
  (t) => {
    const { configure, path, run, running } = fixture(t);
    configure('gowa');
    running(...base);
    const lock = lockFile(path('data/live/ipc/adapter/api.sock.lock'), 'socket');
    try {
      const { calls, output } = run(['update'], 1);
      assert.match(output, /Stop group-agent-gowa/);
      assert(!calls.flat().includes('down'));
      assert.equal(run(['stop']).calls[0]?.at(-1), 'down');
      assert.match(run(['backup'], 1).output, /Cannot lock storage/);
    } finally {
      lock.close();
    }
    running(...base);
    const { calls } = run(['update']);
    assert.deepEqual(calls[0]?.slice(-5), ['build', 'gate', 'core', 'viewer', 'import']);
    assert.equal(calls[1]?.at(-1), 'down');
    assert.deepEqual(calls[2]?.slice(-3), base);
    assert(!calls.flat().some((arg) => ['baileys', 'pair'].includes(arg)));
  },
);

test(
  'operator entry point needs no installation, stays local and checks setup before launch',
  { skip },
  (t) => {
    const { run, path, configure } = fixture(t);
    assert.match(run(['--help']).output, /retry-failed/);
    assert.match(run(['doctor'], 1).output, /Missing .env.live/);
    assert(!existsSync(path('private')));
    run(['setup']);
    assert.match(run(['doctor'], 1).output, /GROUP_ID/);
    configure();
    assert.match(run(['doctor']).output, /is stopped/);
    assert.match(run(['start'], 1).output, /pair/);
    assert.match(run(['jobs'], 1).output, /Core unavailable.*start --core-only/);
    const start = run(['start', '--core-only']).calls[0]!;
    assert.equal(start[start.indexOf('--project-name') + 1], 'group-agent-live');
    assert.deepEqual(start.slice(-3), ['gate', 'core', 'viewer']);
    assert.match(run(['viewer']).output, /127\.0\.0\.1:4664/);
    run(['--demo', 'setup']);
    assert.match(run(['--demo', 'viewer']).output, /127\.0\.0\.1:4663/);
    assert.match(run(['--demo', 'pair'], 1).output, /disabled/);
  },
);

test(
  'pairing refuses redirection and overlapping sessions and startup requires saved credentials',
  { skip },
  (t) => {
    const { run, path, configure, running } = fixture(t);
    configure();
    running(...base);
    assert.match(run(['pair'], 1).output, /interactive/);
    running(...base, 'baileys');
    assert.match(run(['pair'], 1).output, /Stop the adapter/);
    assert.match(run(['start', '--core-only'], 1).output, /already running/);
    running(...base, 'pair');
    assert.equal(run(['update'], 1).calls.length, 0);
    assert.equal(run(['start'], 1).calls.length, 0);
    running(...base);
    mkdirSync(path('data/live/adapter/whatsapp'));
    const db = new DatabaseSync(path('data/live/adapter/whatsapp/state.sqlite'));
    chmodSync(path('data/live/adapter/whatsapp/state.sqlite'), 0o600);
    chmodSync(path('data/live/adapter/whatsapp'), 0o700);
    db.exec(
      "CREATE TABLE account(group_id TEXT, creds TEXT); INSERT INTO account VALUES('123456@g.us',NULL)",
    );
    assert.match(run(['start'], 1).output, /pair/);
    assert.match(run(['jobs'], 1).output, /Core unavailable.*start --core-only/);
    db.prepare('UPDATE account SET creds=?').run(JSON.stringify({ me: { id: 'synthetic' } }));
    db.close();
    assert.equal(run(['start']).calls.at(-1)?.at(-1), 'baileys');
    assert.match(run(['restart', 'baileys'], 1).output, /stopped/);
    assert.deepEqual(run(['restart', 'viewer']).calls[0]?.slice(-2), [
      '--force-recreate',
      'viewer',
    ]);
    assert.deepEqual(run(['logs', 'core', '--tail', '3', '-f']).calls[0]?.slice(-5), [
      'logs',
      '--tail',
      '3',
      '--follow',
      'core',
    ]);
  },
);

test(
  'import resolves files from the caller, sends only stdin and previews by default',
  { skip },
  (t) => {
    const { run, root, path, running, configure } = fixture(t);
    configure();
    running(...base);
    const file = 'PRIVATE_EXPORT with spaces.txt';
    writeFileSync(join(root, file), 'PRIVATE_EXPORT');
    const args = run(['import', file, '--offset-minutes=-120', '--month-first']).calls[0]!;
    assert.deepEqual(args.slice(-7), [
      'run',
      '--rm',
      '--no-deps',
      '-T',
      'import',
      '--offset-minutes=-120',
      '--month-first',
    ]);
    assert.equal(readFileSync(path('received'), 'utf8'), 'PRIVATE_EXPORT');
    assert.equal(run(['import', '--commit'], 0, 'second').calls[0]!.at(-1), '--commit');
    assert.equal(readFileSync(path('received'), 'utf8'), 'second');
    assert.equal(run(['import', 'missing-PRIVATE_EXPORT'], 1).calls.length, 0);
    // An export folder is mounted read-only. Its chat text still arrives on stdin.
    const folder = join(root, 'export folder');
    mkdirSync(folder);
    writeFileSync(join(folder, '_chat.txt'), 'FOLDER_EXPORT');
    const mounted = run(['import', folder, '--names', '--commit']).calls[0]!;
    assert.deepEqual(
      mounted.slice(-10),
      [
        'run',
        '--rm',
        '--no-deps',
        '-T',
        '--volume',
        folder + ':/export:ro',
        'import',
        '--media=/export',
        '--names',
        '--offset-minutes=0',
      ]
        .concat('--commit')
        .slice(-10),
    );
    assert.equal(readFileSync(path('received'), 'utf8'), 'FOLDER_EXPORT');
    mkdirSync(join(root, 'empty'));
    assert.equal(run(['import', join(root, 'empty')], 1).calls.length, 0);
  },
);

test(
  'an update builds first, snapshots offline and preserves the running service set',
  { skip },
  (t) => {
    const { run, path, configure, running } = fixture(t);
    configure();
    running(...base);
    writeFileSync(path('fail-build'), '');
    assert.equal(run(['update'], 23).calls.length, 1);
    rmSync(path('fail-build'));
    assert.equal(run(['backup'], 1).calls.length, 0);
    assert.equal(run(['restore', 'backup', '--commit'], 1).calls.length, 0);
    const { calls } = run(['update']);
    assert.equal(calls.length, 3);
    assert(calls[0]?.includes('build'));
    assert.equal(calls[1]?.at(-1), 'down');
    assert.deepEqual(calls[2]?.slice(-3), base);
    assert.equal(readdirSync(path('private/backups')).length, 1);
    assert.equal(run(['update']).calls.length, 1);
    running(...base);
    writeFileSync(path('.env.live'), 'MODE=demo');
    assert.equal(run(['stop']).calls.at(-1)?.at(-1), 'down');
  },
);

test(
  'starting after an interrupted pairing-state write recovers the last committed session',
  { skip },
  (t) => {
    const { configure, path, run } = fixture(t);
    configure();
    const dir = path('data/live/adapter/whatsapp');
    mkdirSync(dir, { mode: 0o700 });
    const crash = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
    import {DatabaseSync} from 'node:sqlite';
    process.umask(0o077);
    const db=new DatabaseSync('state.sqlite');
    db.exec("PRAGMA cache_size=8; CREATE TABLE account (group_id TEXT, creds TEXT); CREATE TABLE blobs (val BLOB)");
    db.prepare("INSERT INTO account VALUES('123456@g.us',?)").run(JSON.stringify({me:{id:'synthetic'}}));
    db.exec("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<100) INSERT INTO blobs SELECT zeroblob(4096) FROM n");
    db.exec("BEGIN IMMEDIATE; UPDATE account SET creds=NULL; UPDATE blobs SET val=randomblob(4096)");
    process.kill(process.pid,'SIGKILL');
  `,
      ],
      { cwd: dir },
    );
    assert.equal(crash.signal, 'SIGKILL');
    assert(existsSync(join(dir, 'state.sqlite-journal')));
    assert.equal(run(['start']).calls[0]?.at(-1), 'baileys');
    assert(!existsSync(join(dir, 'state.sqlite-journal')));
  },
);

test(
  'offline operations reject storage still mounted by a differently named Docker project',
  { skip },
  (t) => {
    const { path, run, configure } = fixture(t);
    configure();
    writeFileSync(path('mounted'), '');
    assert.match(run(['backup'], 1).output, /Stop this project/);
    assert.match(run(['restore', 'some-copy', '--commit'], 1).output, /Stop this project/);
    assert(!existsSync(path('private/backups')));
  },
);

test(
  'shutdown skips no active tools, clears exited one-offs, verifies down and works after an interrupted restore',
  { skip },
  (t) => {
    const { path, run, running } = fixture(t);
    running(...base, 'pair');
    assert.match(run(['stop'], 1).output, /active pairing/);
    running(...base);
    mkdirSync(path('private'), { recursive: true });
    writeFileSync(path('private/restore-live'), '{}');
    writeFileSync(path('exited'), '');
    writeFileSync(path('remain'), '');
    assert.match(run(['stop'], 1).output, /remain after shutdown/);
    assert(!existsSync(path('exited')));
    rmSync(path('remain'));
    assert.match(run(['stop']).output, /Stopped/);
    assert.match(run(['setup'], 1).output, /interrupted/);
  },
);

test('a service lock protects state even when Docker reports no containers', { skip }, (t) => {
  const { path, run, configure } = fixture(t);
  configure();
  const lock = lockFile(path('data/live/ipc/core/api.sock.lock'), 'socket');
  try {
    assert.match(run(['backup'], 1).output, /Cannot lock storage/);
    assert.match(run(['restore', 'copy', '--commit'], 1).output, /Cannot lock storage/);
  } finally {
    lock.close();
  }
  assert.match(run(['backup']).output, /Verified private backup/);
});

test(
  'update preflights every private file before taking a working deployment down',
  { skip },
  (t) => {
    const { path, configure, running, run } = fixture(t);
    configure();
    running(...base);
    writeFileSync(path('data/live/audit/stale'), 'synthetic');
    chmodSync(path('data/live/audit/stale'), 0o644);
    const { calls, output } = run(['update'], 1);
    assert.match(output, /unsafe/);
    assert(!calls.some((call) => call.includes('down')));
  },
);

test(
  'a second instance has its own project, files, ports and unit, and live is unchanged',
  { skip },
  (t) => {
    const { configure, path, run } = fixture(t);
    configure('gowa');
    const two = ['--instance', 't-two'];
    const projects = () => readFileSync(path('projects'), 'utf8').trim().split('\n');
    assert.match(run([...two, 'doctor'], 1).output, /Missing \.env\.t-two/);
    assert.match(run([...two, 'setup'], 1).output, /with a viewer port and a webhook port/);
    const ports = (viewer: string, webhook: string) => [
      ...two,
      'setup',
      '--viewer-port',
      viewer,
      '--webhook-port',
      webhook,
    ];
    assert.match(
      run(ports('4670', '3012'), 1).output,
      /GOWA_WEBHOOK_PORT 3012 in \.env\.t-two is also used by the instance live/,
    );
    assert(!existsSync(path('.env.t-two')));
    assert.match(run(ports('4670', '3020')).output, /unit/);
    assert.match(run(ports('4671', '3021'), 1).output, /already exists/);
    writeFileSync(
      path('.env.t-two'),
      readFileSync(path('.env.t-two'), 'utf8')
        .replace('GROUP_ID=', 'GROUP_ID=123456@g.us')
        .replace('WHATSAPP_TRANSPORT=baileys', 'WHATSAPP_TRANSPORT=gowa')
        .replace('GOWA_ENV_FILE=', 'GOWA_ENV_FILE=/srv/router/t-two.env'),
    );
    writeFileSync(path('secrets/t-two/openai'), 'SYNTHETIC_KEY');

    rmSync(path('projects'), { force: true });
    assert.match(run([...two, 'doctor']).output, /group-agent-gowa-t-two/);
    const start = run([...two, 'start']).calls[0]!;
    assert.equal(start[start.indexOf('--project-name') + 1], 'group-agent-t-two');
    assert.deepEqual(start.slice(-3), ['gate', 'core', 'viewer']);
    assert.match(run([...two, 'viewer']).output, /127\.0\.0\.1:4670/);
    assert.match(run([...two, 'status']).output, /group-agent-t-two/);
    assert.match(run([...two, 'backup']).output, /Verified private backup/);
    assert(
      projects().every(
        (filter) =>
          filter === 'label=com.docker.compose.project=group-agent-t-two' ||
          filter.startsWith('volume=' + path('data/t-two')),
      ),
    );
    const [copy] = readdirSync(path('private/backups'));
    assert.match(copy!, /^t-two-/);
    const manifest = JSON.parse(
      readFileSync(path(`private/backups/${copy}/manifest.json`), 'utf8'),
    ) as { mode: string; entries: [string, string][] };
    assert.equal(manifest.mode, 't-two');
    assert(manifest.entries.every(([name]) => /^(?:\.env\.|data\/|secrets\/)t-two\b/.test(name)));

    // Live keeps its project, port, commands and unit.
    const live = run(['start']).calls[0]!;
    assert.equal(live[live.indexOf('--project-name') + 1], 'group-agent-live');
    assert.match(run(['viewer']).output, /127\.0\.0\.1:4664/);
    const app = path('');
    const unit = (args: string[]) => run([...args, 'unit']).output;
    const first = unit([]);
    assert.match(first, /group-agent-gowa\.service/);
    for (const line of [
      `WorkingDirectory=${app}`,
      `ExecStart=${process.execPath} ${app}/src/runtime/gowa.ts live`,
      `BindReadOnlyPaths=${app}/.env.live %h/whatsapp/gowa.env %h/whatsapp/data/gowa/statics/media`,
      `BindReadOnlyPaths=${app}/secrets/live/core ${app}/secrets/live/gate-adapter ${app}/secrets/live/adapter`,
      `BindReadOnlyPaths=${app}/data/live/ipc/core ${app}/data/live/ipc/gate-adapter`,
      `BindPaths=${app}/data/live/ipc/adapter ${app}/data/live/adapter/gowa`,
      'ProtectHome=tmpfs',
      'IPAddressDeny=any',
    ])
      assert(first.split('\n').includes(line), line);
    assert.doesNotMatch(first, /t-two|@[A-Z_]+@/);
    // The second unit binds only its own files and its own credential file.
    const second = unit(two);
    assert.match(second, /group-agent-gowa-t-two\.service/);
    assert(
      second
        .split('\n')
        .includes(
          `BindReadOnlyPaths=${app}/.env.t-two /srv/router/t-two.env %h/whatsapp/data/gowa/statics/media`,
        ),
    );
    assert.match(second, /gowa\.ts t-two\n/);
    assert.doesNotMatch(second, /\/live\b|\.env\.live|whatsapp\/gowa\.env|@[A-Z_]+@/);
    assert.match(run(['--demo', 'unit'], 1).output, /disabled in the demo/);

    // A port that another instance took later stops doctor and start before Docker runs.
    writeFileSync(
      path('.env.t-two'),
      readFileSync(path('.env.t-two'), 'utf8').replace('VIEWER_PORT=4670', 'VIEWER_PORT=4664'),
    );
    for (const command of ['doctor', 'start']) {
      const { calls, output } = run([...two, command], 1);
      assert.match(output, /VIEWER_PORT 4664 in \.env\.t-two is also used by the instance live/);
      assert.equal(calls.length, 0);
    }
    assert.match(
      run(['doctor'], 1).output,
      /VIEWER_PORT 4664 in \.env\.live is also used by the instance t-two/,
    );
  },
);

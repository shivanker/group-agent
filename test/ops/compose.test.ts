import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkEngine, compose, containers } from '../../scripts/ops/compose.ts';

test('host deployment pins its project, daemon, profile, and settings even under conflicting exports', (t) => {
  const bin = mkdtempSync(join(tmpdir(), 'ops-compose-'));
  const old = process.env;
  t.after(() => {
    process.env = old;
    rmSync(bin, { force: true, recursive: true });
  });
  writeFileSync(
    join(bin, 'docker'),
    `#!/usr/bin/env node
const args=process.argv.slice(2),env=process.env;
switch(args[0]) {
  case 'info': console.log('["name=rootless"]');break;
  case 'ps': console.log(JSON.stringify([env.ROOT||process.cwd(),'pair','running','Up','True','1'.repeat(64),'healthy']));break;
  case 'compose': if(env.PWD!==process.cwd())process.exit(4); console.log(JSON.stringify({args,...Object.fromEntries(['MODE','INSTANCE','GATE_NETWORK','GROUP_ID','COMPOSE_FILE','COMPOSE_PROFILES','DOCKER_HOST'].map(k=>[k,env[k]]))}));break;
  default:process.exit(2);
}
`,
    { mode: 0o700 },
  );
  process.env = {
    PATH: bin + ':' + old.PATH,
    COMPOSE_PROFILES: 'baileys,tools',
    COMPOSE_FILE: 'other.yml',
    MODE: 'live',
    GATE_NETWORK: 'bridge',
    GROUP_ID: 'private',
    INSTANCE: 'live',
  };
  // A named instance is a live project of its own. Its name never reaches another project.
  for (const [instance, mode] of [
    ['demo', 'demo'],
    ['live', 'live'],
    ['t-two', 'live'],
  ] as const) {
    const out = JSON.parse(compose(instance, {}, ['config', '--quiet'], ''));
    assert.deepEqual(out, {
      args: [
        'compose',
        '--file',
        'compose.yaml',
        '--project-name',
        'group-agent-' + instance,
        '--env-file',
        '/dev/null',
        ...(mode === 'demo' ? [] : ['--profile', 'baileys']),
        'config',
        '--quiet',
      ],
      MODE: mode,
      INSTANCE: instance,
      GATE_NETWORK: mode === 'demo' ? 'none' : 'bridge',
      DOCKER_HOST: 'unix:///var/run/docker.sock',
    });
  }
  assert.throws(checkEngine, /rootful/);
  assert.deepEqual(containers('live'), [
    {
      service: 'pair',
      state: 'running',
      status: 'Up',
      oneOff: true,
      id: '1'.repeat(64),
      health: 'healthy',
    },
  ]);
  symlinkSync(process.cwd(), join(bin, 'link'));
  process.env.ROOT = join(bin, 'link');
  assert.equal(containers('live').length, 1);
  process.env.ROOT = '/different';
  assert.throws(() => containers('live'), /another checkout/);
  process.env.DOCKER_HOST = 'ssh://remote.invalid';
  assert.throws(() => containers('live'), /local Docker/);
});

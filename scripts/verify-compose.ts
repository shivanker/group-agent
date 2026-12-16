import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import type { AuditRecord } from '../src/shared/audit.ts';

type Compose = (args: string[], input?: string) => string;

// TEST-NET-1 is reserved for documentation. A timeout is not evidence of
// isolation. Require the kernel to reject the connection locally.
const probe = `
  import assert from 'node:assert/strict';
  import {connect} from 'node:net';
  import {once} from 'node:events';
  import {existsSync,openSync} from 'node:fs';
  import {Resolver} from 'node:dns/promises';
  const role=process.argv[2];
  const viewer=role==='viewer';
  const timer=setTimeout(()=>process.exit(1),5000);
  assert.notEqual(process.getuid(),0);
  assert.throws(()=>openSync('/write-test','w'),{code:'EROFS'});
  const connection=connect(443,'192.0.2.1');
  await assert.rejects(once(connection,'connect'),{code:viewer||role==='playground'?'EPERM':'ENETUNREACH'});
  const resolver=new Resolver({tries:1,timeout:1000});
  resolver.setServers(['192.0.2.1']);
  await assert.rejects(resolver.resolve4('test.invalid'));
  assert.equal(existsSync('/run/secrets/openai'),role==='gate');
  assert.equal(existsSync('/run/secrets/anthropic'),role==='gate');
  assert.equal(existsSync('/run/secrets/members'),role==='core');
  assert.equal(existsSync('/run/secrets/operator'),role==='core');
  assert.equal(existsSync('/app/node_modules/baileys'),role==='baileys');
  assert.equal(existsSync('/audit/requests.sqlite'),viewer||role==='gate');
  if(role==='playground'){
    for(const path of ['/state','/context','/ipc','/run/secrets','/app/src/runtime/adapter.ts','/app/src/core/worker.ts'])
      assert.equal(existsSync(path),false,path);
  }
  if(viewer) {
    assert.equal(existsSync('/state'),false);
    assert.throws(()=>openSync('/audit/requests.sqlite','r+'),{code:'EROFS'});
  }
  if(role==='baileys')await import('./packages/baileys/src/index.ts');
  if(role==='core'){
    const {endpoint}=await import('./src/runtime/common.ts');
    const {remoteGate}=await import('./src/shared/gateway.ts');
    await assert.rejects(remoteGate(endpoint('gate-core'),process.argv[3]).read('https://test.invalid/private-canary?token=hidden-canary'),{status:403});
  }
  clearTimeout(timer);
`;

export async function verifyDemo(compose: Compose, base: string) {
  const meta = await fetch(base + '/api/meta');
  assert.equal(meta.status, 200);
  assert.equal(((await meta.json()) as { demo?: boolean }).demo, true);
  const trace = randomBytes(16).toString('hex');
  for (const service of ['gate', 'core', 'viewer', 'playground', 'baileys']) {
    // Run the viewer probe through its additional inbound-only entrypoint.
    // Override the Baileys command so the socket and account never start.
    const command =
      service === 'core' || service === 'gate'
        ? ['exec', '-T', service, 'node']
        : ['run', '--rm', '--no-deps', '-T', service];
    compose([...command, '--input-type=module', '-', service, trace], probe);
    console.info('Isolation verified for', service);
  }
  const origin = 'http://127.0.0.1:4665';
  const form = new FormData();
  form.set('question', 'When is the release?');
  form.set('model', 'smart');
  const preview = await fetch(origin + '/api/draft', {
    method: 'POST',
    headers: { origin },
    body: form,
  });
  assert.equal(preview.status, 200);
  assert.match(await preview.text(), /Monday at 10 am/);
  const response = await fetch(base + '/api/records?trace=' + trace);
  assert.equal(response.status, 200);
  const { records } = (await response.json()) as { records: AuditRecord[] };
  assert.equal(records.length, 1);
  assert.equal(records[0]?.decision, 'blocked');
  assert.equal(records[0]?.reason, 'unapproved URL');
  assert.doesNotMatch(JSON.stringify(records), /canary/);
  assert.equal(
    (await fetch(base + '/api/meta', { headers: { origin: 'http://foreign.invalid' } })).status,
    403,
  );
  assert.equal((await fetch(base + '/api/meta', { method: 'POST' })).status, 405);

  const sample =
    '22/11/26, 00:01 - Jordan: @agent synthetic ' + trace + ' https://test.invalid/ignored\n';
  function load(commit = false) {
    const output = compose(
      ['run', '--rm', '--no-deps', '-T', 'import', ...(commit ? ['--commit'] : [])],
      sample,
    );
    return JSON.parse(output) as { selected: number; duplicates: number };
  }
  assert.equal(load().selected, 1);
  assert.equal(load(true).selected, 1);
  assert.equal(load(true).duplicates, 1);
  compose(['restart', 'gate', 'core']);
  compose(['up', '--wait', '--wait-timeout', '60', '-d', 'gate', 'core', 'viewer']);
  assert.equal(load().duplicates, 1);
  for (let i = 0; i < 20; i++) {
    const next = await fetch(base + '/api/records?trace=' + trace).catch(() => undefined);
    if (next?.ok) {
      assert.deepEqual(((await next.json()) as { records: AuditRecord[] }).records, records);
      console.info('Verified redacted audit, read-only viewer and repeat import across a restart.');
      return;
    }
    await wait(250);
  }
  throw new Error('Viewer did not recover after a gate restart');
}

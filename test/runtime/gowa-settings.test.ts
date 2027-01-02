import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gowaEnvFile, settings } from '../../src/runtime/gowa.ts';

// A synthetic home and checkout. HOME points away from the operator's real GOWA file.
test('each GOWA adapter instance reads its own settings and the credential file they name', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gowa-settings-'));
  const cwd = process.cwd(),
    home = process.env.HOME;
  t.after(() => {
    process.chdir(cwd);
    process.env.HOME = home;
    rmSync(root, { recursive: true, force: true });
  });
  process.env.HOME = root;
  mkdirSync(join(root, 'whatsapp'));
  mkdirSync(join(root, 'app'));
  process.chdir(join(root, 'app'));
  const credentials = (file: string, auth: string, secret = 's'.repeat(24)) =>
    writeFileSync(file, `APP_BASIC_AUTH=${auth}\nWHATSAPP_WEBHOOK_SECRET=${secret}\n`);
  const instance = (name: string, changes: Record<string, string> = {}) =>
    writeFileSync(
      '.env.' + name,
      Object.entries({
        MODE: 'live',
        WHATSAPP_TRANSPORT: 'gowa',
        GROUP_ID: '123456@g.us',
        GOWA_MODE: 'intake',
        GOWA_SELF_JID: '111@s.whatsapp.net',
        GOWA_DEVICE_ID: 'main',
        GOWA_PORT: '3010',
        GOWA_WEBHOOK_PORT: '3012',
        ...changes,
      })
        .map(([key, value]) => key + '=' + value)
        .join('\n') + '\n',
    );
  credentials(join(root, 'whatsapp/gowa.env'), 'gowa:shared');
  credentials(join(root, 'router-t-two.env'), 't-two:own', 'r'.repeat(32));

  // The first instance, without the setting, keeps today's file.
  instance('live');
  assert.equal(gowaEnvFile(''), join(root, 'whatsapp/gowa.env'));
  assert.equal(settings('live').auth, 'gowa:shared');
  // A second instance behind a router: its own port, its own pair and secret.
  instance('t-two', {
    GOWA_PORT: '3030',
    GOWA_WEBHOOK_PORT: '3020',
    GOWA_ENV_FILE: join(root, 'router-t-two.env'),
  });
  const two = settings('t-two');
  assert.deepEqual(
    [two.auth, two.secret, two.env.GOWA_PORT, two.env.GOWA_WEBHOOK_PORT],
    ['t-two:own', 'r'.repeat(32), 3030, 3020],
  );
  assert.equal(settings('live').auth, 'gowa:shared');
  // Calls and requests between agents are off unless set to the literal true.
  const off = ({ env }: ReturnType<typeof settings>) => [
    env.CALLS,
    env.AGENT_REQUESTS,
    env.ANSWER_AGENTS,
  ];
  assert.deepEqual(off(two), ['false', 'false', 'false']);
  instance('t-two', { GOWA_ENV_FILE: join(root, 'router-t-two.env'), CALLS: 'true' });
  assert.deepEqual(off(settings('t-two')), ['true', 'false', 'false']);
  instance('t-two', { GOWA_ENV_FILE: join(root, 'router-t-two.env'), ANSWER_AGENTS: 'yes' });
  assert.throws(() => settings('t-two'));
  // Without their own credential file they would reach GOWA with its shared ones.
  for (const key of ['CALLS', 'AGENT_REQUESTS', 'ANSWER_AGENTS']) {
    instance('t-two', { [key]: 'true' });
    assert.throws(() => settings('t-two'), /need GOWA_ENV_FILE in \.env\.t-two/);
  }
  instance('t-two', { GOWA_ENV_FILE: join(root, 'router-t-two.env') });

  // The same checks on the two values as before, whichever file holds them.
  for (const [auth, secret] of [
    ['no-colon', 'r'.repeat(32)],
    ['a:b,c:d', 'r'.repeat(32)],
    ['t-two:own', 'short'],
  ]) {
    credentials(join(root, 'router-t-two.env'), auth!, secret);
    assert.throws(() => settings('t-two'));
  }
  for (const path of ['relative.env', '/a/../gowa.env', '/a/./b', '/with space', '/%h/x'])
    assert.throws(() => gowaEnvFile(path), path);
  for (const name of ['demo', 'example', 'Live', '../live']) assert.throws(() => settings(name));
});

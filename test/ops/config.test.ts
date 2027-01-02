import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { readConfig, readiness, type Mode } from '../../scripts/ops/config.ts';

const uid = process.getuid?.(),
  gid = process.getgid?.();
const skip = !uid || !gid ? 'Checks require a non-root Linux user' : false;
const secret = randomBytes(32).toString('hex');

// A synthetic deployment in a temporary working directory, never the operator's checkout.
function fixture(t: TestContext, mode: Mode) {
  const cwd = process.cwd();
  const root = mkdtempSync(join(tmpdir(), 'agent-config-'));
  t.after(() => {
    process.chdir(cwd);
    rmSync(root, { recursive: true, force: true });
  });
  copyFileSync(new URL('../../.env.example', import.meta.url), join(root, '.env.example'));
  process.chdir(root);
  const env = (changes: Record<string, string | undefined> = {}) => {
    const settings = {
      MODE: mode,
      RUN_AS: `${uid}:${gid}`,
      GATE_NETWORK: mode === 'live' ? 'bridge' : 'none',
      GROUP_ID: '',
      VIEWER_PORT: '4664',
      VIEWER_SERVE_ORIGIN: '',
      ...changes,
    };
    const lines = Object.entries(settings).flatMap(([k, v]) =>
      v === undefined ? [] : [k + '=' + v],
    );
    writeFileSync('.env.' + mode, lines.join('\n') + '\n', { mode: 0o600 });
  };
  env();
  for (const base of ['data', 'secrets'])
    mkdirSync(base + '/' + mode, { recursive: true, mode: 0o700 });
  for (const dir of ['core', 'gate', 'adapter', 'audit', 'ipc/core', 'ipc/adapter'])
    mkdirSync(`data/${mode}/${dir}`, { recursive: true, mode: 0o700 });
  for (const dir of ['ipc/gate-core', 'ipc/gate-adapter'])
    mkdirSync(`data/${mode}/${dir}`, { mode: 0o700 });
  const write = (name: string, value: string) =>
    writeFileSync(`secrets/${mode}/${name}`, value, { mode: 0o600 });
  for (const name of [
    'core',
    'adapter',
    'gate-core',
    'gate-adapter',
    'import',
    'members',
    'operator',
  ])
    write(name, randomBytes(32).toString('hex') + '\n');
  for (const name of ['openai', 'anthropic', 'github', 'tool-permit']) write(name, '');
  return { env, write, check: () => readiness(mode, readConfig(mode)) };
}

test('a prepared demo is ready and passes on only known settings', { skip }, (t) => {
  const { env, check } = fixture(t, 'demo');
  env({ NODE_OPTIONS: '--require=evil.js', VIEWER_SERVE_ORIGIN: 'https://box.tail1.ts.net:4663' });
  const config = readConfig('demo');
  assert.equal(config.NODE_OPTIONS, undefined);
  assert.equal(config.VIEWER_SERVE_ORIGIN, 'https://box.tail1.ts.net:4663');
  assert.deepEqual(check(), []);
  // Blank stands for the default, 0 for no cap.
  for (const DAILY_BUDGET_USD of ['', '0', '12.50', '1000']) {
    env({ DAILY_BUDGET_USD });
    assert.deepEqual(check(), []);
  }
  env({ WHATSAPP_TRANSPORT: 'gowa' });
  assert.throws(() => readConfig('demo'), /GOWA is live only/);
});

test('setup errors are rejected without echoing values', { skip }, (t) => {
  const { env } = fixture(t, 'live');
  const cases: [Record<string, string | undefined>, RegExp][] = [
    [{ MODE: undefined }, /set MODE=live/],
    [{ MODE: 'demo' }, /set MODE=live/],
    [{ GATE_NETWORK: 'host' }, /set GATE_NETWORK=bridge/],
    [{ WHATSAPP_TRANSPORT: 'unknown' }, /WHATSAPP_TRANSPORT/],
    [{ WHATSAPP_TRANSPORT: '' }, /WHATSAPP_TRANSPORT/],
    [{ RUN_AS: '0:0' }, /set RUN_AS/],
    [{ VIEWER_PORT: '80' }, /VIEWER_PORT/],
    [{ VIEWER_PORT: '4664x' }, /VIEWER_PORT/],
    [{ VIEWER_SERVE_ORIGIN: 'https://box.tail1.ts.net/' }, /VIEWER_SERVE_ORIGIN/],
    [{ VIEWER_SERVE_ORIGIN: 'http://box.tail1.ts.net' }, /VIEWER_SERVE_ORIGIN/],
    [{ VIEWER_SERVE_ORIGIN: 'https://box.tail1.ts.net:443' }, /VIEWER_SERVE_ORIGIN/],
    [{ VIEWER_SERVE_ORIGIN: 'https://example.org' }, /VIEWER_SERVE_ORIGIN/],
  ];
  for (const [changes, message] of cases) {
    env(changes);
    assert.throws(() => readConfig('live'), message, JSON.stringify(changes));
    assert.throws(
      () => readConfig('live'),
      (error: Error) => {
        for (const value of Object.values(changes))
          if (value && value !== 'demo') assert.equal(error.message.includes(value), false);
        return true;
      },
    );
  }
  assert.throws(() => readConfig('demo'), /Missing \.env\.demo\. Run setup/);
  env();
  chmodSync('.env.live', 0o644);
  assert.throws(() => readConfig('live'), /Unsafe \.env\.live/);
});

test('live readiness requires a group and the keys the gate needs', { skip }, (t) => {
  const { env, write, check } = fixture(t, 'live');
  assert.equal(readConfig('live').WHATSAPP_TRANSPORT, 'baileys');
  assert.deepEqual(readConfig('live').GROUP_ID, '');
  assert.deepEqual(check(), [
    'Set GROUP_ID in .env.live to the exact numeric WhatsApp group JID, such as 123456789@g.us.',
    'Put the openai API key alone on one line in secrets/live/openai, or change the provider and model settings in .env.live so openai is unused.',
  ]);
  env({ GROUP_ID: 'Family chat' });
  write('openai', secret + '\n');
  assert.equal(check().length, 1);
  assert.match(check()[0]!, /GROUP_ID in \.env\.live must be a numeric group JID/);
  env({ GROUP_ID: '123456-789@g.us', QUICK_PROVIDER: 'anthropic' });
  assert.match(check().join(), /anthropic API key/);
  env({
    GROUP_ID: '123456@g.us',
    SMART_PROVIDER: 'anthropic',
    QUICK_PROVIDER: 'anthropic',
    TRANSCRIPTION_MODEL: 'off',
    EMBEDDING_MODEL: 'off',
  });
  write('openai', '');
  write('anthropic', secret);
  assert.deepEqual(check(), []);
  const live = {
    GROUP_ID: '123456@g.us',
    SMART_PROVIDER: 'anthropic',
    QUICK_PROVIDER: 'anthropic',
    TRANSCRIPTION_MODEL: 'off',
    EMBEDDING_MODEL: 'off',
  };
  // A direct chat is named by the person's phone JID and needs GOWA.
  const direct = { ...live, GROUP_ID: '447700900123@s.whatsapp.net' };
  env(direct);
  assert.deepEqual(check(), [
    "A direct chat in GROUP_ID needs WHATSAPP_TRANSPORT=gowa in .env.live, and must not be the agent's own number.",
  ]);
  const gowa = {
    ...direct,
    WHATSAPP_TRANSPORT: 'gowa',
    GOWA_SELF_JID: '447700900999@s.whatsapp.net',
  };
  // Without the account's LID, a deletion that names the chat by it would be missed.
  env(gowa);
  assert.deepEqual(check(), [
    "A direct chat needs GOWA_SELF_LID in .env.live: the agent's own LID, such as 123@lid.",
  ]);
  env({ ...gowa, GOWA_SELF_LID: '447700900999@s.whatsapp.net' });
  assert.match(check().join(), /needs GOWA_SELF_LID/);
  env({ ...gowa, GOWA_SELF_LID: '98765@lid' });
  assert.deepEqual(check(), []);
  // A group does not need it.
  env({ ...live, WHATSAPP_TRANSPORT: 'gowa', GOWA_SELF_JID: gowa.GOWA_SELF_JID });
  assert.deepEqual(check(), []);
  env({ ...direct, WHATSAPP_TRANSPORT: 'gowa', GOWA_SELF_JID: direct.GROUP_ID });
  assert.match(check().join(), /must not be the agent's own number/);
  for (const GROUP_ID of ['447700900123:2@s.whatsapp.net', '447700900123@lid', '+447700900123']) {
    env({ ...live, GROUP_ID, WHATSAPP_TRANSPORT: 'gowa' });
    assert.match(check().join(), /GROUP_ID in \.env\.live must be a numeric group JID/);
  }
  env({ ...live, GITHUB_REPOS: 'acme/widgets, https://github.com/acme/tools' });
  assert.match(check().join(), /GITHUB_REPOS in \.env\.live must be blank or up to eight/);
  env({ ...live, GITHUB_REPOS: 'acme/widgets,acme/tools' });
  assert.deepEqual(check(), [
    'Put a GitHub token that can read the GITHUB_REPOS repositories alone on one line in secrets/live/github, or clear GITHUB_REPOS in .env.live.',
  ]);
  write('github', 'synthetic-token\n');
  assert.deepEqual(check(), []);
  for (const names of ['acme/secrets', 'acme/widgets,tools', 'https://github.com/acme/tools']) {
    env({ ...live, GITHUB_REPOS: 'acme/widgets,acme/tools', GITHUB_ISSUE_REPOS: names });
    assert.deepEqual(check(), [
      'GITHUB_ISSUE_REPOS in .env.live must be blank or name repositories that GITHUB_REPOS lists, separated by commas.',
    ]);
  }
  env({ ...live, GITHUB_REPOS: 'acme/widgets,acme/tools', GITHUB_ISSUE_REPOS: 'Acme/Tools' });
  assert.deepEqual(check(), []);
  for (const url of ['http://permit.example.com/mcp/home', 'https://permit.example.com/']) {
    env({ ...live, TOOL_PERMIT_URL: url });
    assert.match(check()[0]!, /^TOOL_PERMIT_URL in \.env\.live must be blank or one address/);
  }
  env({ ...live, TOOL_PERMIT_URL: 'https://permit.example.com/mcp/home' });
  const needsKey = [
    'Put the agent key from tool-permit, which starts with tpk_, alone on one line in secrets/live/tool-permit, or clear TOOL_PERMIT_URL in .env.live.',
  ];
  assert.deepEqual(check(), needsKey);
  write('tool-permit', secret);
  assert.deepEqual(check(), needsKey);
  write('tool-permit', 'tpk_' + 'k'.repeat(43) + '\n');
  assert.deepEqual(check(), []);
  // Calls and requests between agents go through the router, with a credential file of its own.
  const routed = {
    ...live,
    WHATSAPP_TRANSPORT: 'gowa',
    GOWA_SELF_JID: gowa.GOWA_SELF_JID,
    GOWA_ENV_FILE: '/home/someone/router/family.env',
  };
  for (const key of ['CALLS', 'AGENT_REQUESTS', 'ANSWER_AGENTS']) {
    env({ ...live, WHATSAPP_TRANSPORT: 'gowa', GOWA_SELF_JID: gowa.GOWA_SELF_JID, [key]: 'true' });
    assert.deepEqual(check(), [
      `${key}=true in .env.live needs WHATSAPP_TRANSPORT=gowa and GOWA_ENV_FILE naming this agent's router credentials, with GOWA_PORT set to the router's port.`,
    ]);
    env({ ...routed, [key]: 'true' });
    assert.deepEqual(check(), []);
    env({ ...routed, [key]: 'yes' });
    assert.deepEqual(check(), [`Set ${key} in .env.live to true or false.`]);
  }
});

test('readiness reports invalid settings and unsafe storage without values', { skip }, (t) => {
  const { env, write, check } = fixture(t, 'demo');
  env({
    READ_PAGES: 'yes',
    DIRECT_TAGS_ONLY: 'yes',
    SCHEDULES: 'on',
    TIMEZONE: 'Mars/Phobos',
    SMART_PROVIDER: 'gemini',
    QUICK_MODEL: '../model',
    AUDIT_DAYS: '0',
    DAILY_BUDGET_USD: '1001',
    MAX_MEDIA_MB: '57',
  });
  write('operator', secret.toUpperCase());
  write('members', '');
  rmSync('data/demo/ipc/gate-core', { recursive: true });
  symlinkSync(tmpdir(), 'data/demo/ipc/gate-core');
  chmodSync('data/demo/audit', 0o755);
  linkSync('secrets/demo/core', 'core-copy');
  rmSync('secrets/demo/anthropic');
  const issues = check();
  for (const pattern of [
    /READ_PAGES/,
    /DIRECT_TAGS_ONLY/,
    /SCHEDULES/,
    /TIMEZONE/,
    /SMART_PROVIDER/,
    /QUICK_MODEL/,
    /AUDIT_DAYS/,
    /DAILY_BUDGET_USD in \.env\.demo to US dollars from 0 to 1000/,
    /MAX_MEDIA_MB/,
    /secrets\/demo\/operator must hold/,
    /secrets\/demo\/members must hold/,
    /Unsafe data\/demo\/ipc\/gate-core/,
    /Unsafe data\/demo\/audit/,
    /Unsafe secrets\/demo\/core/,
    /Missing secrets\/demo\/anthropic/,
  ])
    assert.equal(issues.filter((issue) => pattern.test(issue)).length, 1, String(pattern));
  assert.equal(issues.length, 15);
  assert.doesNotMatch(
    issues.join(),
    new RegExp(`${secret}|yes|gemini|Mars|\\.\\./model|${tmpdir()}`, 'i'),
  );

  rmSync('secrets', { recursive: true });
  assert.deepEqual(
    check().filter((issue) => issue.includes('secrets')),
    [
      'Missing secrets. Run setup for this instance.',
      'Missing secrets/demo. Run setup for this instance.',
    ],
  );
});

test('operator access requires a unique credential without printing its value', { skip }, (t) => {
  const { check, write } = fixture(t, 'demo');
  write('import', secret);
  write('operator', secret);
  const issues = check().join('\n');
  assert.match(issues, /operator must have a distinct/);
  assert(!issues.includes(secret));
});

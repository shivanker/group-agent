import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../../src/runtime/import-cli.ts', import.meta.url));
function reject(args: string[], input: Buffer | string, hint: RegExp) {
  const { status, stderr, stdout } = spawnSync(process.execPath, [entry, ...args], {
    env: { MODE: 'demo' },
    encoding: 'utf8',
    input,
  });
  assert.equal(status, 2);
  assert.equal(stdout, '');
  assert.match(stderr, hint);
  assert.doesNotMatch(stderr, /CANARY|Service unavailable/);
}

test('import rejects bad arguments without echoing them or reading service credentials', () => {
  reject(['--CANARY'], 'CANARY', /--offset-minutes/);
  reject(['--offset-minutes=841'], 'CANARY', /-720 to 840/);
  reject(['--offset-minutes='], 'CANARY', /-720 to 840/);
});

test('import distinguishes a bad export from unavailable services and never prints file contents', () => {
  for (const input of ['', 'PK\x03\x04CANARY', 'CANARY\0', Buffer.from([0xff, 0xfe])])
    reject(['--commit'], input, /UTF-8.*32 MiB/);
});

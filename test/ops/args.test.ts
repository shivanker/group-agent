import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCommand } from '../../scripts/ops/args.ts';

test('operations default to live, changes need explicit flags and paired devices are live only', () => {
  assert.equal(parseCommand(['status'])?.mode, 'live');
  assert.equal(parseCommand(['--demo', 'restart', 'core'])?.mode, 'demo');
  assert.equal(parseCommand(['logs', '-f', '--tail', '10', 'core'])?.values.follow, true);
  assert.equal(parseCommand(['logs', 'baileys'])?.argument, 'baileys');
  assert.equal(parseCommand(['restore', './backup'])?.values.commit, undefined);
  assert.equal(
    parseCommand(['import', '--offset-minutes=-720', './chat file'])?.argument,
    './chat file',
  );
  assert.equal(parseCommand(['import', '--', '--commit'])?.values.commit, undefined);
  assert.equal(parseCommand(['retry-failed', '--kind', 'embed', '--commit'])?.values.commit, true);
  for (const args of [[], ['--demo'], ['help'], ['--help'], ['import', '--help']])
    assert.equal(parseCommand(args), undefined);
});

test('refuse ambiguous input or unsupported operations before doing any work', () => {
  for (const arg of [
    '--demo pair',
    'logs pair',
    'logs --tail -1',
    'logs --tail 10001',
    '--demo logs baileys',
    'logs whatsapp',
    'restart import',
    'start --commit',
    'retry-failed --kind reply',
    'build-memory --kind memory',
    'build-memory now',
    'restore --commit',
    'update now',
    'stop -- --remove-orphans',
    'backup /x /y',
    'import --offset-minutes=841',
    'import --month-first --month-first',
    'restore backup --commit --commit',
    'toString',
    '__proto__',
    'start --unknown',
  ]) {
    assert.throws(() => parseCommand(arg.split(' ')), arg);
  }
  assert.throws(
    () => parseCommand(['--synthetic-private']),
    (e) => !String(e).includes('synthetic-private'),
  );
});

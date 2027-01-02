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

test('an instance is named once, live stays the default and demo keeps its flag', () => {
  const parse = (arg: string) => parseCommand(arg.split(' '));
  assert.deepEqual([parse('status')?.instance, parse('status')?.mode], ['live', 'live']);
  assert.deepEqual([parse('--demo jobs')?.instance, parse('--demo jobs')?.mode], ['demo', 'demo']);
  assert.equal(parse('--instance demo jobs')?.mode, 'demo');
  assert.equal(parse('--instance live status')?.instance, 'live');
  const named = parse('--instance t-two logs baileys');
  assert.deepEqual([named?.instance, named?.mode, named?.argument], ['t-two', 'live', 'baileys']);
  assert.equal(parse('--instance=t-two unit')?.command, 'unit');
  const created = parse('--instance t-two setup --viewer-port 4670 --webhook-port 3020');
  assert.deepEqual(
    [created?.values['viewer-port'], created?.values['webhook-port']],
    ['4670', '3020'],
  );
  assert.equal(parse('--instance t-two'), undefined);
  for (const arg of [
    '--demo --instance t-two status',
    '--instance t-two --instance t-three status',
    '--instance Live status',
    '--instance example status',
    '--instance ../live status',
    '--instance ' + 'x'.repeat(25) + ' status',
    '--demo unit',
    'setup --viewer-port 4670 --webhook-port 3020',
    '--demo setup --viewer-port 4670 --webhook-port 3020',
    '--instance t-two setup --viewer-port 4670',
    '--instance t-two setup --viewer-port 80 --webhook-port 3020',
    '--instance t-two setup --viewer-port 4670 --webhook-port 65536',
    '--instance t-two start --viewer-port 4670 --webhook-port 3020',
  ])
    assert.throws(() => parse(arg), arg);
});

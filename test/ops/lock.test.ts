import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { acquire } from '../../scripts/ops/lock.ts';

test('other processes can administer a different mode, never the same mode until release', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ops-lock-'));
  const cwd = process.cwd();
  process.chdir(dir);
  t.after(() => {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  });
  const script = new URL('../../scripts/ops/lock.ts', import.meta.url);
  const run = (mode: string) =>
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        'import {acquire} from ' +
          JSON.stringify(script.href) +
          '; acquire(process.argv[1]).close()',
        mode,
      ],
      { stdio: 'pipe' },
    );
  const lock = acquire('live');
  try {
    assert.throws(() => run('live'), /Operator lock unavailable/);
    run('demo');
  } finally {
    lock.close();
  }
  run('live');
});

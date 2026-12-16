import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import { lockFile } from '../../src/shared/lock.ts';
import { OperatorError, type Invocation } from './args.ts';

export function privateDirectory(path: string) {
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (!existing) mkdirSync(path, { mode: 0o700 });
  else {
    if (!existing.isDirectory() || existing.uid !== process.getuid?.())
      throw new OperatorError('Expected a private directory owned by the current user.');
    if (existing.mode & 0o077) chmodSync(path, 0o700);
  }
}

export function checkRestore(mode: Invocation['mode']) {
  if (lstatSync('private/restore-' + mode, { throwIfNoEntry: false }))
    throw new OperatorError(
      'An earlier restore was interrupted. Keep services stopped and see the recovery section in docs/operations.md.',
    );
}

// An advisory per-checkout lock for operator actions. A crash or Ctrl+C
// releases the SQLite lock without requiring stale PID or lock file cleanup.
export function acquire(mode: Invocation['mode'], command?: Invocation['command']) {
  privateDirectory('private');
  if (command !== 'stop') checkRestore(mode);
  try {
    return lockFile('private/' + mode + '.lock', 'operator');
  } catch {
    throw new OperatorError(
      'Operator lock unavailable. Check for another action in progress or unsafe permissions under private/.',
    );
  }
}

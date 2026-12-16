// Keep the operator entry point runnable from a clean checkout without npm ci.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { help, parseCommand, OperatorError, type Invocation } from './ops/args.ts';
import { containers } from './ops/compose.ts';
import { readConfig } from './ops/config.ts';
import { acquire, checkRestore } from './ops/lock.ts';
import {
  doctor,
  requireReady,
  offline,
  services,
  snapshot,
  status,
  viewer,
} from './ops/services.ts';
import { restore } from './ops/snapshots.ts';
import { servePlayground } from './ops/playground.ts';
import { queue } from './ops/work.ts';

async function run(input: Invocation) {
  const { mode, command, argument, values } = input;
  switch (command) {
    case 'setup': {
      const result = spawnSync(process.execPath, ['scripts/setup.ts', mode], { stdio: 'inherit' });
      if (result.status !== 0)
        throw new OperatorError('Setup failed. Check private storage permissions.');
      if (mode === 'live')
        console.info('Configure .env.live and secrets/live, then run ./agent doctor.');
      return;
    }
    case 'status':
      return status(mode, containers(mode));
    case 'stop':
    case 'logs':
      return services(input, {}); // remain available even after a configuration error
    case 'backup':
      return snapshot(mode, argument);
    case 'restore': {
      const result = values.commit
        ? offline(mode, () => restore(mode, argument!, true))
        : restore(mode, argument!, false);
      console.info('Verified', mode, 'backup from', result.created);
      if (result.previous) console.info('Previous private state retained in', result.previous);
      if (mode === 'live')
        console.info(
          'A stale restore can repeat work and roll back reply protection. Never run one linked account on two hosts.',
        );
      console.info(
        values.commit
          ? 'Restored offline. Review settings and run doctor before starting.'
          : 'No changes made. Use --commit with services stopped to restore.',
      );
      return;
    }
  }

  checkRestore(mode);
  const config = readConfig(mode);
  switch (command) {
    case 'playground':
      requireReady(mode, config);
      return servePlayground(config, !!values.intake);
    case 'doctor':
      return doctor(mode, config);
    case 'viewer':
      return viewer(config);
    case 'jobs':
    case 'retry-failed':
      requireReady(mode, config);
      return queue(input, config);
    default:
      return services(input, config);
  }
}

async function main() {
  const input = parseCommand(process.argv.slice(2));
  if (!input) return console.info(help);
  if (process.platform !== 'linux' || !process.getuid?.() || !process.getgid?.())
    throw new OperatorError('Use an unprivileged Linux account with Docker access.');
  // Resolve filenames from the caller's directory. All deployment paths are
  // rooted at the checkout, even when invoked from elsewhere.
  if (
    input.argument &&
    ['import', 'backup', 'restore'].includes(input.command) &&
    !(input.command === 'import' && input.argument === '-')
  )
    input.argument = resolve(input.argument);
  process.chdir(fileURLToPath(new URL('..', import.meta.url)));
  process.umask(0o077);
  const readOnly =
    ['viewer', 'status', 'logs', 'doctor', 'jobs'].includes(input.command) ||
    (['restore', 'retry-failed'].includes(input.command) && !input.values.commit);
  const lock = readOnly ? undefined : acquire(input.mode, input.command);
  try {
    await run(input);
  } finally {
    lock?.close();
  }
}

main().catch((error) => {
  // Parsing, SQLite and filesystem errors can contain sensitive values or paths.
  console.error(
    error instanceof OperatorError
      ? error.message
      : 'Operation failed. Check private files, ownership, free space and docs/operations.md.',
  );
  process.exitCode ||= 1;
});

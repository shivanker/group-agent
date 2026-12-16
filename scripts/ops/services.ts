import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { type Invocation, OperatorError } from './args.ts';
import {
  baseServices,
  checkEngine,
  finishedTool,
  removeFinishedTools,
  compose,
  containers,
  storageMounted,
  type Container,
} from './compose.ts';
import { checkPrivate, type Mode, readiness } from './config.ts';
import { backup, preflightBackup } from './snapshots.ts';
import { withServiceLocks } from './lock.ts';
import { importChat, jobSummary } from './work.ts';

const session = 'data/live/adapter/whatsapp/state.sqlite';
const localUrl = (config: Record<string, string>) => 'http://127.0.0.1:' + config.VIEWER_PORT + '/';

export function viewer(config: Record<string, string>) {
  console.info('Local viewer', localUrl(config));
  if (config.VIEWER_SERVE_ORIGIN)
    console.info('Configured Tailscale origin', config.VIEWER_SERVE_ORIGIN + '/');
}

export function status(mode: Mode, list: Container[]) {
  console.info('group-agent-' + mode, list.length ? '' : 'is stopped.');
  for (const row of list)
    console.info(row.service.padEnd(12), row.status, row.oneOff ? '(one-off)' : '');
}

function healthy(list: Container[], service: string) {
  return list.some(
    (row) =>
      row.service === service && row.state === 'running' && row.health === 'healthy' && !row.oneOff,
  );
}

export function requireReady(mode: Mode, config: Record<string, string>) {
  const issues = readiness(mode, config);
  if (issues.length) throw new OperatorError(issues.join('\n'));
}

export async function doctor(mode: Mode, config: Record<string, string>) {
  requireReady(mode, config);
  checkEngine();
  compose(mode, config, ['config', '--quiet']);
  console.info(
    'Local settings, private storage, required key files and Docker configuration passed.',
  );
  const list = containers(mode).filter((row) => !finishedTool(row));
  status(mode, list);
  if (list.length) {
    if (
      !baseServices.every((service) => healthy(list, service)) ||
      list.some((row) => row.oneOff || !healthy(list, row.service))
    )
      throw new OperatorError(
        'Deployment is incomplete, unhealthy or running a one-off tool. Check status and logs.',
      );
    try {
      const res = await fetch(localUrl(config) + 'api/meta', {
        redirect: 'error',
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok || ((await res.json()) as { demo?: boolean }).demo !== (mode === 'demo'))
        throw new Error();
    } catch {
      throw new OperatorError('Viewer health check failed. Check the local port and mode.');
    }
    await jobSummary(mode, config);
    console.info(
      'The local viewer reports the expected mode and the core accepts the operator key.',
    );
  }
  if (mode === 'live') {
    if (!healthy(list, 'whatsapp'))
      console.info(
        existsSync(session)
          ? 'WhatsApp is stopped. Session state exists.'
          : 'First pairing needs ./agent start --core-only and ./agent pair.',
      );
    console.info('Provider access and WhatsApp delivery require a live test.');
  }
}

// Read a yes/no result only when the adapter and pairing container are absent.
// A cancelled first pairing also leaves an account database behind.
function paired(group: string) {
  if (!existsSync(session)) return false;
  const problem =
    checkPrivate('data/live/adapter/whatsapp', 'directory') ?? checkPrivate(session, 'file');
  if (problem) throw new OperatorError(problem);
  // SQLite needs write access to roll back a hot journal after a crash.
  // Restrict the query itself and never return the credential payload.
  const db = new DatabaseSync(session);
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
    return !!db
      .prepare("SELECT 1 FROM account WHERE group_id=? AND json_type(creds,'$.me.id')='text'")
      .get(group);
  } finally {
    db.close();
  }
}

export function offline<T>(mode: Mode, action: () => T): T {
  if (containers(mode).length || storageMounted(mode))
    throw new OperatorError(
      'Stop this project first with ./agent ' +
        (mode === 'demo' ? '--demo ' : '') +
        'stop and close any one-off tools.',
    );
  return withServiceLocks(mode, action);
}

export function snapshot(mode: Mode, path?: string) {
  console.info(
    'Verified private backup',
    offline(mode, () => backup(mode, path)),
  );
  console.info('Includes credentials. Protect it and keep a separate off-host copy.');
}

export function services(input: Invocation, config: Record<string, string>) {
  const { command, argument, values, mode } = input;
  const all = containers(mode);
  const list = all.filter((row) => !finishedTool(row));
  const run = (...args: string[]) => compose(mode, config, args);
  if (command === 'logs') {
    run(
      'logs',
      '--tail',
      values.tail ?? '50',
      ...(values.follow ? ['--follow'] : []),
      ...(argument ? [argument] : []),
    );
    return;
  }
  if (list.some((row) => row.oneOff || ['import', 'pair', 'replay'].includes(row.service)))
    throw new OperatorError(
      'Close the active pairing, import or replay container before continuing.',
    );
  const down = () => {
    if (list.length) run('down');
    removeFinishedTools(all);
    if (containers(mode).length)
      throw new OperatorError(
        'Containers remain after shutdown. Check status and close any running tools.',
      );
  };
  if (command === 'stop') {
    down();
    console.info('Stopped group-agent-' + mode + '. Private state was preserved.');
    return;
  }

  requireReady(mode, config);
  const active = list
    .filter((row) => ['running', 'restarting'].includes(row.state))
    .map((row) => row.service);
  if (command === 'pair' || command === 'import') {
    if (!healthy(list, 'gate') || !healthy(list, 'core'))
      throw new OperatorError(
        'Start the gate and core first with ./agent ' +
          (mode === 'demo' ? '--demo start' : 'start --core-only') +
          '.',
      );
    if (command === 'import') return importChat(input, config);
    if (list.some((row) => row.service === 'whatsapp'))
      throw new OperatorError(
        'Stop the adapter before pairing. Use ./agent stop and ./agent start --core-only.',
      );
    if (!process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY)
      throw new OperatorError(
        'Pair only in a private, interactive terminal without logging or redirection.',
      );
    console.info(
      'Keep the QR private. After credentials are saved, press Ctrl+C and run ./agent start.',
    );
    run('run', '--rm', '--no-deps', 'pair');
    return;
  }

  const up = (...args: string[]) => run('up', '-d', '--wait', '--wait-timeout', '120', ...args);
  if (command === 'start') {
    const withAdapter = mode === 'live' && !values['core-only'];
    if (!withAdapter && active.includes('whatsapp'))
      throw new OperatorError(
        'WhatsApp is already running. Stop the project before starting only the core services.',
      );
    if (withAdapter && !active.includes('whatsapp') && !paired(config.GROUP_ID!))
      throw new OperatorError(
        'No saved pairing for this group. Run ./agent start --core-only and ./agent pair first.',
      );
    up(...baseServices, ...(withAdapter ? ['whatsapp'] : []));
    viewer(config);
    return;
  }
  if (command === 'restart') {
    if (!active.length || (argument && !active.includes(argument)))
      throw new OperatorError('Service is stopped. Use start first.');
    up('--no-build', '--no-deps', '--force-recreate', ...(argument ? [argument] : active));
    return;
  }
  if (command !== 'update') throw new OperatorError('Unsupported service operation.');
  if (
    list.length &&
    (active.length !== list.length || !baseServices.every((name) => active.includes(name)))
  )
    throw new OperatorError('Run update on a complete deployment or stop it first.');
  // Build before downtime. Preserve a core-only installation or a stopped one.
  run('build', ...baseServices, 'import', ...(mode === 'live' ? ['whatsapp', 'pair'] : ['replay']));
  preflightBackup(mode);
  if (all.length) down();
  try {
    snapshot(mode);
  } catch (error) {
    if (active.length)
      console.error(
        'Backup failed during update. Services remain stopped. Check disk space and permissions before restarting.',
      );
    throw error;
  }
  if (active.length) up('--no-build', ...active);
  else console.info('Images built. Services remain stopped.');
}

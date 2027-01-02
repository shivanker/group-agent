import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { callLocal } from '../../src/shared/rpc.ts';
import { lockFile } from '../../src/shared/lock.ts';
import { cli, type Invocation, OperatorError } from './args.ts';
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
import { checkPrivate, readConfig, readiness } from './config.ts';
import { portClashes } from './instances.ts';
import { modeOf } from './layout.ts';
import { unitName } from './unit.ts';
import { backup, preflightBackup } from './snapshots.ts';
import { withServiceLocks } from './lock.ts';
import { importChat, jobSummary } from './work.ts';

const session = (instance: string) => `data/${instance}/adapter/whatsapp/state.sqlite`;
const gowaNotice = (instance: string) =>
  `GOWA is managed separately. Check it with systemctl --user status ${unitName(instance)}.`;
const localUrl = (config: Record<string, string>) => 'http://127.0.0.1:' + config.VIEWER_PORT + '/';

export function viewer(config: Record<string, string>) {
  console.info('Local viewer', localUrl(config));
  if (config.VIEWER_SERVE_ORIGIN)
    console.info('Configured Tailscale origin', config.VIEWER_SERVE_ORIGIN + '/');
}

export async function status(instance: string, list: Container[]) {
  console.info('group-agent-' + instance, list.length ? '' : 'container stack is stopped.');
  for (const row of list)
    console.info(row.service.padEnd(12), row.status, row.oneOff ? '(one-off)' : '');
  if (modeOf(instance) !== 'live') return;
  try {
    if (readConfig(instance).WHATSAPP_TRANSPORT !== 'gowa') return;
  } catch {
    return; // Container status stays available with a broken configuration.
  }
  try {
    const token = readFileSync(`secrets/${instance}/adapter`, 'utf8').trim();
    const socketPath = `data/${instance}/ipc/adapter/api.sock`;
    const result = (await callLocal({ token, socketPath }, '/v1/health', null, {
      timeoutMs: 1500,
    })) as { mode: string; pending: number };
    if (!['intake', 'live'].includes(result.mode) || !Number.isSafeInteger(result.pending))
      throw new Error();
    console.info('GOWA receiver running in', result.mode, 'mode. Queued events', result.pending);
  } catch {
    console.info('GOWA receiver unavailable.', gowaNotice(instance));
  }
}

function healthy(list: Container[], service: string) {
  return list.some(
    (row) =>
      row.service === service && row.state === 'running' && row.health === 'healthy' && !row.oneOff,
  );
}

function checkGowaConflict(instance: string, list: Container[]) {
  if (list.some((row) => row.service === 'baileys' && !['exited', 'dead'].includes(row.state)))
    throw new OperatorError(`Baileys is still active. Run ${cli(instance)}stop before using GOWA.`);
}

export function requireReady(instance: string, config: Record<string, string>) {
  const issues = [...readiness(instance, config), ...portClashes(instance, config)];
  if (issues.length) throw new OperatorError(issues.join('\n'));
}

export async function doctor(instance: string, config: Record<string, string>) {
  const mode = modeOf(instance);
  requireReady(instance, config);
  checkEngine();
  compose(instance, config, ['config', '--quiet']);
  console.info(
    'Local settings, private storage, required key files and Docker configuration passed.',
  );
  const list = containers(instance).filter((row) => !finishedTool(row));
  await status(instance, list);
  const gowa = config.WHATSAPP_TRANSPORT === 'gowa';
  if (gowa) {
    console.info(gowaNotice(instance));
    checkGowaConflict(instance, list);
  }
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
    await jobSummary(instance, config);
    console.info(
      'The local viewer reports the expected mode and the core accepts the operator key.',
    );
  }
  if (mode === 'live') {
    if (!gowa && !healthy(list, 'baileys'))
      console.info(
        existsSync(session(instance))
          ? 'Baileys is stopped. Session state exists.'
          : `First pairing needs ${cli(instance)}start --core-only and ${cli(instance)}pair.`,
      );
    console.info('Provider access and WhatsApp delivery require a live test.');
  }
}

// Read a yes/no result only when the adapter and pairing container are absent.
// A cancelled first pairing also leaves an account database behind.
function paired(instance: string, group: string) {
  const path = session(instance);
  if (!existsSync(path)) return false;
  const problem =
    checkPrivate(`data/${instance}/adapter/whatsapp`, 'directory') ?? checkPrivate(path, 'file');
  if (problem) throw new OperatorError(problem);
  // SQLite needs write access to roll back a hot journal after a crash.
  // Restrict the query itself and never return the credential payload.
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
    return !!db
      .prepare("SELECT 1 FROM account WHERE group_id=? AND json_type(creds,'$.me.id')='text'")
      .get(group);
  } finally {
    db.close();
  }
}

export function offline<T>(instance: string, action: () => T): T {
  if (containers(instance).length || storageMounted(instance))
    throw new OperatorError(
      `Stop this project first with ${cli(instance)}stop and close any one-off tools.`,
    );
  return withServiceLocks(instance, action);
}

export function snapshot(instance: string, path?: string) {
  console.info(
    'Verified private backup',
    offline(instance, () => backup(instance, path)),
  );
  console.info('Includes credentials. Protect it and keep a separate off-host copy.');
}

export function services(input: Invocation, config: Record<string, string>) {
  const { command, argument, values, instance, mode } = input;
  const all = containers(instance);
  const list = all.filter((row) => !finishedTool(row));
  const run = (...args: string[]) => compose(instance, config, args);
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
    if (containers(instance).length)
      throw new OperatorError(
        'Containers remain after shutdown. Check status and close any running tools.',
      );
  };
  if (command === 'stop') {
    down();
    console.info('Stopped group-agent-' + instance + ' containers. Private state was preserved.');
    return;
  }

  const gowa = config.WHATSAPP_TRANSPORT === 'gowa';
  if (gowa) {
    if (command === 'pair')
      throw new OperatorError('./agent pair is only for Baileys. ' + gowaNotice(instance));
    checkGowaConflict(instance, list);
  }
  requireReady(instance, config);
  const active = list
    .filter((row) => ['running', 'restarting'].includes(row.state))
    .map((row) => row.service);
  if (command === 'pair' || command === 'import') {
    if (!healthy(list, 'gate') || !healthy(list, 'core'))
      throw new OperatorError(
        'Start the gate and core first with ' +
          cli(instance) +
          (mode === 'demo' ? 'start' : 'start --core-only') +
          '.',
      );
    if (command === 'import') return importChat(input, config);
    if (list.some((row) => row.service === 'baileys'))
      throw new OperatorError(
        `Stop the adapter before pairing. Use ${cli(instance)}stop and ${cli(instance)}start --core-only.`,
      );
    if (!process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY)
      throw new OperatorError(
        'Pair only in a private, interactive terminal without logging or redirection.',
      );
    console.info(
      `Keep the QR private. After credentials are saved, press Ctrl+C and run ${cli(instance)}start.`,
    );
    run('run', '--rm', '--no-deps', 'pair');
    return;
  }

  const up = (...args: string[]) => run('up', '-d', '--wait', '--wait-timeout', '120', ...args);
  if (command === 'start') {
    const withAdapter = mode === 'live' && !gowa && !values['core-only'];
    if (!withAdapter && active.includes('baileys'))
      throw new OperatorError(
        'Baileys is already running. Stop the project before starting only the core services.',
      );
    if (withAdapter && !active.includes('baileys') && !paired(instance, config.GROUP_ID!))
      throw new OperatorError(
        `No saved pairing for this group. Run ${cli(instance)}start --core-only and ${cli(instance)}pair first.`,
      );
    up(...baseServices, ...(withAdapter ? ['baileys'] : []));
    if (gowa) console.info(gowaNotice(instance));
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
  const tools = mode === 'demo' ? ['replay'] : gowa ? [] : ['baileys', 'pair'];
  run('build', ...baseServices, 'import', ...tools);
  preflightBackup(instance);
  if (gowa) {
    // The core and gate still own their locks. Probe just the host adapter
    // before downtime, then snapshot takes all service locks as usual.
    try {
      lockFile(`data/${instance}/ipc/adapter/api.sock.lock`, 'socket').close();
    } catch {
      throw new OperatorError(
        `Cannot lock adapter storage. Stop ${unitName(instance)} with systemctl --user and check socket directory permissions before updating.`,
      );
    }
  }
  if (all.length) down();
  try {
    snapshot(instance);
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

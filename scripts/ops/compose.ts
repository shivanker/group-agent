import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { resolve } from 'node:path';
import { OperatorError, type Invocation } from './args.ts';
import { persistent, ipc } from './layout.ts';

type Mode = Invocation['mode'];
export const baseServices = ['gate', 'core', 'viewer'];
export type Container = { service: string; state: string; status: string; oneOff: boolean };

// Never let a shell export, a stray .env file or an active remote context pick
// the group, project, Compose file, profiles or daemon on an operator's behalf.
function environment(config: Record<string, string> = {}) {
  const env = { ...process.env };
  if (
    (env.DOCKER_HOST && env.DOCKER_HOST !== 'unix:///var/run/docker.sock') ||
    (env.DOCKER_CONTEXT && env.DOCKER_CONTEXT !== 'default')
  )
    throw new OperatorError('Use the local Docker Engine on this host.');
  const schema = parseEnv(readFileSync('.env.example', 'utf8'));
  for (const key of Object.keys(env))
    if (key.startsWith('COMPOSE_') || Object.hasOwn(schema, key) || key === 'DOCKER_CONTEXT')
      delete env[key];
  return { ...env, ...config, DOCKER_HOST: 'unix:///var/run/docker.sock' };
}

function inspect(args: string[]) {
  const result = spawnSync('docker', args, {
    env: environment(),
    encoding: 'utf8',
    timeout: 15000,
  });
  if (result.status !== 0)
    throw new OperatorError(
      'Cannot inspect Docker. Check local Docker Engine and access to its socket.',
    );
  return result.stdout.trim();
}

export function checkEngine() {
  if (/rootless|userns/.test(inspect(['info', '--format', '{{json .SecurityOptions}}'])))
    throw new OperatorError('Use rootful Docker Engine without user namespace remapping.');
}

export function containers(mode: Mode): Container[] {
  // Compose ps can omit one-off containers or require a valid .env file.
  // A restore must also work from a fresh checkout without any settings.
  const format =
    '[{{json (.Label "com.docker.compose.project.working_dir")}},{{json (.Label "com.docker.compose.service")}},{{json .State}},{{json .Status}},{{json (.Label "com.docker.compose.oneoff")}}]';
  const lines = inspect([
    'ps',
    '--all',
    '--no-trunc',
    '--filter',
    'label=com.docker.compose.project=group-agent-' + mode,
    '--format',
    format,
  ]);
  return lines
    ? lines.split('\n').map((line) => {
        const [root, service, state, status, oneOff] = JSON.parse(line);
        if (root !== process.cwd())
          throw new OperatorError(
            'This Docker project belongs to another checkout. Use that directory.',
          );
        if (
          ![...baseServices, 'whatsapp', 'replay', 'pair', 'import'].includes(service) ||
          typeof state !== 'string' ||
          typeof status !== 'string' ||
          !['True', 'False'].includes(oneOff)
        )
          throw new OperatorError(
            'Unexpected container in this Docker project. Check docker ps -a.',
          );
        return { service, state, status, oneOff: oneOff === 'True' };
      })
    : [];
}

// A manually renamed Compose project can still own the same bind mounts.
export function storageMounted(mode: Mode) {
  const paths = ['', ...persistent, ...ipc].map((dir) => resolve('data', mode, dir));
  return !!inspect([
    'ps',
    '--all',
    '--quiet',
    ...paths.flatMap((path) => ['--filter', 'volume=' + path]),
  ]);
}

export function compose(
  mode: Mode,
  config: Record<string, string>,
  args: string[],
  input?: number | string,
) {
  const result = spawnSync(
    'docker',
    [
      'compose',
      '--file',
      'compose.yaml',
      '--project-name',
      'group-agent-' + mode,
      '--env-file',
      '/dev/null',
      ...(mode === 'live' ? ['--profile', 'whatsapp'] : []),
      ...args,
    ],
    {
      encoding: 'utf8',
      stdio:
        typeof input === 'string'
          ? ['pipe', 'pipe', 'inherit']
          : [input ?? 'inherit', 'inherit', 'inherit'],
      input: typeof input === 'string' ? input : undefined,
      env: environment({
        ...config,
        MODE: mode,
        GATE_NETWORK: mode === 'live' ? 'bridge' : 'none',
      }),
    },
  );
  if (result.status !== 0) {
    process.exitCode = result.signal === 'SIGINT' ? 130 : (result.status ?? 1);
    throw new OperatorError(
      result.signal === 'SIGINT'
        ? 'Interrupted.'
        : 'Compose failed. Check the output above and run ./agent ' +
            (mode === 'demo' ? '--demo ' : '') +
            'doctor.',
    );
  }
  return result.stdout ?? '';
}

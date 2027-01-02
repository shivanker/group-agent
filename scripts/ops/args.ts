import { parseArgs } from 'node:util';
import { modeOf, validInstance } from './layout.ts';

export class OperatorError extends Error {}

const commands = {
  setup:
    'Create missing private files without replacing settings or keys. Ports create an instance',
  start: 'Start services and wait for health. Use --core-only before pairing',
  stop: 'Remove containers and keep all private data',
  restart: 'Recreate running services, optionally just one',
  status: 'List containers and health, including one-off tools',
  logs: 'Show the last 50 service log lines. Use -f to follow',
  pair: 'Link WhatsApp in a private terminal, with the adapter stopped',
  doctor: 'Check local configuration, Docker and service health without provider calls',
  viewer: 'Print local and configured private viewer URLs',
  import: 'Preview a UTF-8 export from a file, export folder or stdin. --commit writes it',
  jobs: 'Count current jobs by kind and status without printing chat data',
  'retry-failed': 'Preview failed background work. --commit requeues it, never replies',
  'build-memory': 'Preview how many notes no memory page holds yet. --commit files them',
  backup: 'Snapshot stopped services into a new private directory',
  restore: 'Verify a backup. --commit restores it offline and keeps the old state',
  update: 'Rebuild from this checkout and apply to running services',
  unit: "Print the systemd user unit for this instance's GOWA adapter",
} as const;
type Command = keyof typeof commands;

const options = {
  'core-only': { type: 'boolean' },
  follow: { type: 'boolean', short: 'f' },
  tail: { type: 'string' },
  commit: { type: 'boolean' },
  'offset-minutes': { type: 'string' },
  'month-first': { type: 'boolean' },
  'include-overlaps': { type: 'boolean' },
  names: { type: 'boolean' },
  kind: { type: 'string' },
  'viewer-port': { type: 'string' },
  'webhook-port': { type: 'string' },
} as const;
const allowed: Partial<Record<Command, (keyof typeof options)[]>> = {
  setup: ['viewer-port', 'webhook-port'],
  start: ['core-only'],
  logs: ['follow', 'tail'],
  import: ['commit', 'month-first', 'include-overlaps', 'offset-minutes', 'names'],
  restore: ['commit'],
  'retry-failed': ['commit', 'kind'],
  'build-memory': ['commit'],
};

export const help = `Usage   ./agent [--demo | --instance NAME] COMMAND [OPTIONS]

Defaults to the instance live. Use --demo for the isolated offline project, or --instance
for another separate agent from this checkout: lowercase letters, digits and dashes.

${Object.entries(commands)
  .map(([key, text]) => '  ' + key.padEnd(15) + text)
  .join('\n')}

  setup [--viewer-port N --webhook-port N]   (both create a new named instance)
  start [--core-only]
  restart [SERVICE]
  logs [SERVICE] [-f|--follow] [--tail N]
  import [FILE|FOLDER] [--offset-minutes=N] [--month-first] [--include-overlaps] [--names] [--commit]
  retry-failed [--kind attachment|links|embed|consolidate|memory] [--commit]
  build-memory [--commit]
  backup [NEW_DIRECTORY]
  restore DIRECTORY [--commit]

Services    gate, core, viewer, baileys (live only)
First use   ./agent setup, configure .env.live and secrets/live, then ./agent doctor
Instances   ./agent --instance NAME setup --viewer-port N --webhook-port N
Guide       docs/operations.md
`;

export function parseCommand(args: string[]) {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        ...options,
        demo: { type: 'boolean' },
        instance: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
      tokens: true,
    });
  } catch {
    throw new OperatorError('Invalid option. Run ./agent --help for usage.');
  }
  const { values, positionals, tokens } = parsed;
  const [name, argument] = positionals;
  const global = ['demo', 'instance'];
  if (
    values.help ||
    name === 'help' ||
    args.length === 0 ||
    (!name && tokens.every((token) => token.kind === 'option' && global.includes(token.name)))
  )
    return;
  const invalid = () =>
    new OperatorError('Invalid command or arguments. Run ./agent --help for usage.');
  if (!name || !Object.hasOwn(commands, name)) throw invalid();
  const command = name as Command;
  if (values.demo && values.instance !== undefined) throw invalid();
  const instance = values.demo ? 'demo' : (values.instance ?? 'live');
  if (!validInstance(instance))
    throw new OperatorError(
      'Name an instance with a lowercase letter, then up to 23 lowercase letters, digits or dashes.',
    );
  const mode = modeOf(instance);
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    if (
      seen.has(token.name) ||
      (!global.includes(token.name) && !allowed[command]?.some((key) => key === token.name))
    )
      throw invalid();
    seen.add(token.name);
  }
  if (positionals.length > 2 || (command === 'restore' && !argument)) throw invalid();
  if (argument !== undefined) {
    if (!argument || !['import', 'backup', 'restore', 'restart', 'logs'].includes(command))
      throw invalid();
    if (
      ['logs', 'restart'].includes(command) &&
      !['gate', 'core', 'viewer', ...(mode === 'demo' ? [] : ['baileys'])].includes(argument)
    )
      throw invalid();
  }
  if (mode === 'demo' && (command === 'pair' || command === 'unit'))
    throw new OperatorError('Pairing and GOWA are disabled in the demo.');
  const ports = [values['viewer-port'], values['webhook-port']];
  const port = (value?: string) =>
    /^\d{4,5}$/.test(value ?? '') && +value! >= 1024 && +value! <= 65535;
  if (
    ports.some((value) => value !== undefined) &&
    (mode === 'demo' || instance === 'live' || !ports.every(port))
  )
    throw new OperatorError(
      'Create a named instance with both --viewer-port and --webhook-port, each from 1024 to 65535.',
    );
  if (values.tail !== undefined && !/^(?:[1-9]\d{0,3}|10000)$/.test(values.tail))
    throw new OperatorError('Use --tail with 1 to 10000 lines.');
  const offset = values['offset-minutes'];
  if (
    offset !== undefined &&
    (!/^[+-]?\d+$/.test(offset) || Number(offset) < -720 || Number(offset) > 840)
  )
    throw new OperatorError('Use --offset-minutes=N with an integer from -720 to 840.');
  if (
    values.kind !== undefined &&
    !['attachment', 'links', 'embed', 'consolidate', 'memory'].includes(values.kind)
  )
    throw new OperatorError('Retry attachment, links, embed, consolidate or memory jobs only.');
  return { command, instance, mode, argument, values };
}
export type Invocation = NonNullable<ReturnType<typeof parseCommand>>;

/** The CLI prefix that selects an instance, for hints in messages. */
export function cli(instance: string) {
  return (
    './agent ' +
    (instance === 'live' ? '' : instance === 'demo' ? '--demo ' : '--instance ' + instance + ' ')
  );
}

import { parseArgs } from 'node:util';

export class OperatorError extends Error {}

const commands = {
  setup: 'Create missing private files without replacing settings or keys',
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
} as const;
const allowed: Partial<Record<Command, (keyof typeof options)[]>> = {
  start: ['core-only'],
  logs: ['follow', 'tail'],
  import: ['commit', 'month-first', 'include-overlaps', 'offset-minutes', 'names'],
  restore: ['commit'],
  'retry-failed': ['commit', 'kind'],
  'build-memory': ['commit'],
};

export const help = `Usage   ./agent [--demo] COMMAND [OPTIONS]

Defaults to live. Use --demo for the isolated offline project.

${Object.entries(commands)
  .map(([key, text]) => '  ' + key.padEnd(15) + text)
  .join('\n')}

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
Guide       docs/operations.md
`;

export function parseCommand(args: string[]) {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: { ...options, demo: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
      tokens: true,
    });
  } catch {
    throw new OperatorError('Invalid option. Run ./agent --help for usage.');
  }
  const { values, positionals, tokens } = parsed;
  const [name, argument] = positionals;
  if (values.help || name === 'help' || args.length === 0 || (args.length === 1 && values.demo))
    return;
  const invalid = () =>
    new OperatorError('Invalid command or arguments. Run ./agent --help for usage.');
  if (!name || !Object.hasOwn(commands, name)) throw invalid();
  const command = name as Command;
  const mode: 'demo' | 'live' = values.demo ? 'demo' : 'live';
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    if (
      seen.has(token.name) ||
      (token.name !== 'demo' && !allowed[command]?.some((key) => key === token.name))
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
      !['gate', 'core', 'viewer', ...(values.demo ? [] : ['baileys'])].includes(argument)
    )
      throw invalid();
  }
  if (values.demo && command === 'pair')
    throw new OperatorError('Pairing is disabled in the demo.');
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
  return { command, mode, argument, values };
}
export type Invocation = NonNullable<ReturnType<typeof parseCommand>>;

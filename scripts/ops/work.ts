import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import type { Memory } from '../../src/core/memory/index.ts';
import { operatorToken } from '../../src/shared/operator.ts';
import { callLocal, RpcError } from '../../src/shared/rpc.ts';
import { type Invocation, OperatorError } from './args.ts';
import { compose } from './compose.ts';

export async function queue({ mode, command, values }: Invocation, config: Record<string, string>) {
  const commit = !!values.commit;
  if (mode === 'live' && commit) console.error('Requeued work can incur provider charges.');
  const token = operatorToken(
    readFileSync('secrets/' + mode + '/operator', 'utf8').trim(),
    mode === 'demo' ? 'synthetic' : config.GROUP_ID!,
  );
  const endpoint = { socketPath: 'data/' + mode + '/ipc/core/api.sock', token };
  const invoke = (body: unknown) =>
    callLocal(endpoint, '/v1/' + command, body, { timeoutMs: 15000 }).catch((error) => {
      throw new OperatorError(
        error instanceof RpcError && error.status === 403
          ? 'Operator access denied. Check the configured group, operator key and running core version.'
          : commit
            ? 'Cannot confirm the retry. Check core health and jobs before retrying.'
            : 'Core unavailable. Check status or start it with ./agent ' +
              (mode === 'demo' ? '--demo start.' : 'start --core-only.'),
      );
    });
  if (command === 'jobs') {
    const summary = (await invoke(null)) as ReturnType<Memory['jobs']>;
    console.info('Jobs on current messages (' + mode + ')');
    for (const row of summary.counts)
      console.info(
        row.kind.padEnd(14) +
          row.status.padEnd(12) +
          row.count +
          (row.failure ? '  ' + row.failure : ''),
      );
    if (!summary.counts.length) console.info('No jobs.');
    console.info('Eligible for retry', summary.retryable);
  } else {
    const result = (await invoke({ commit, kind: values.kind })) as ReturnType<
      Memory['retryFailed']
    >;
    console.info(
      commit ? 'Requeued' : 'Preview',
      commit ? result.retried : result.eligible,
      values.kind ?? 'background',
      'jobs (' + mode + ').',
    );
    if (!commit)
      console.info(
        'No changes made. Use --commit to retry eligible jobs. Replies are always excluded.',
      );
  }
}

function openExport(path: string) {
  let file: number | undefined;
  try {
    file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(file);
    if (!stat.isFile() || stat.size === 0 || stat.size > 32 * 1024 * 1024) throw new Error();
    return file;
  } catch {
    if (file !== undefined) closeSync(file);
    throw new OperatorError(
      'Supply a nonempty, regular UTF-8 export file up to 32 MiB or pipe it on stdin.',
    );
  }
}

export function importChat({ mode, values, argument }: Invocation, config: Record<string, string>) {
  const input = argument && argument !== '-' ? openExport(argument) : undefined;
  if (input === undefined && process.stdin.isTTY)
    throw new OperatorError('Give an export file or redirect its contents on stdin.');
  try {
    if (mode === 'live' && values.commit)
      console.error('Committed history can incur provider charges.');
    compose(
      mode,
      config,
      [
        'run',
        '--rm',
        '--no-deps',
        '-T',
        'import',
        '--offset-minutes=' + (values['offset-minutes'] ?? '0'),
        ...(values['month-first'] ? ['--month-first'] : []),
        ...(values['include-overlaps'] ? ['--include-overlaps'] : []),
        ...(values.commit ? ['--commit'] : []),
      ],
      input,
    );
  } finally {
    if (input !== undefined) closeSync(input);
  }
}

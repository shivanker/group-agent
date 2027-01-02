import { closeSync, constants, fstatSync, openSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Memory } from '../../src/core/memory/index.ts';
import { operatorToken } from '../../src/shared/operator.ts';
import { callLocal, RpcError } from '../../src/shared/rpc.ts';
import { cli, type Invocation, OperatorError } from './args.ts';
import { compose } from './compose.ts';
import { modeOf } from './layout.ts';

function operator(
  instance: string,
  config: Record<string, string>,
  route: '/v1/jobs' | '/v1/retry-failed' | '/v1/build-memory',
  request?: { commit: boolean; kind?: string },
) {
  const token = operatorToken(
    readFileSync('secrets/' + instance + '/operator', 'utf8').trim(),
    modeOf(instance) === 'demo' ? 'synthetic' : config.GROUP_ID!,
  );
  const endpoint = { socketPath: 'data/' + instance + '/ipc/core/api.sock', token };
  return callLocal(endpoint, route, request ?? null, { timeoutMs: 15000 }).catch((error) => {
    if (error instanceof RpcError && error.status === 403)
      throw new OperatorError(
        'Operator access denied. Check the group and key. Use update if the running core predates the CLI.',
      );
    if (request?.commit)
      throw new OperatorError(
        'Cannot confirm the change. Check core health and jobs before trying again.',
      );
    throw new OperatorError(
      'Core unavailable. Check status or start it with ' +
        cli(instance) +
        (modeOf(instance) === 'demo' ? 'start.' : 'start --core-only.'),
    );
  });
}

export async function jobSummary(instance: string, config: Record<string, string>) {
  const result = (await operator(instance, config, '/v1/jobs')) as ReturnType<Memory['jobs']>;
  if (!Array.isArray(result?.counts) || !Number.isSafeInteger(result.retryable))
    throw new OperatorError('Unexpected response from the core. Check its version.');
  return result;
}

export async function queue(
  { instance, mode, command, values }: Invocation,
  config: Record<string, string>,
) {
  if (command === 'jobs') {
    const summary = await jobSummary(instance, config);
    console.info('Jobs on current messages (' + instance + ')');
    for (const row of summary.counts)
      console.info(
        row.kind.padEnd(14) +
          row.status.padEnd(12) +
          row.count +
          (row.failure ? '  ' + row.failure : ''),
      );
    if (!summary.counts.length) console.info('No jobs.');
    console.info('Eligible for retry', summary.retryable);
  } else if (command === 'build-memory') {
    const commit = !!values.commit;
    if (mode === 'live' && commit) console.error('Filing notes can incur provider charges.');
    const { notes, queued } = (await operator(instance, config, '/v1/build-memory', {
      commit,
    })) as ReturnType<Memory['buildPages']>;
    console.info(notes, 'notes are not on a memory page (' + instance + ').');
    console.info(
      queued
        ? 'Filing them in the background. Run this again without --commit to see what is left.'
        : commit
          ? 'Nothing queued. There is nothing to file, a pass is already queued or DIRECT_TAGS_ONLY is on.'
          : 'No changes made. Use --commit to file them.',
    );
  } else {
    const commit = !!values.commit;
    if (mode === 'live' && commit) console.error('Requeued work can incur provider charges.');
    const result = (await operator(instance, config, '/v1/retry-failed', {
      commit,
      kind: values.kind,
    })) as ReturnType<Memory['retryFailed']>;
    console.info(
      commit ? 'Requeued' : 'Preview',
      commit ? result.retried : result.eligible,
      values.kind ?? 'background',
      'jobs (' + instance + ').',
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

export function importChat(
  { instance, mode, values, argument }: Invocation,
  config: Record<string, string>,
) {
  // An extracted export folder holds _chat.txt next to its media. Mount it read-only for the tool.
  const folder =
    argument && argument !== '-' && statSync(argument, { throwIfNoEntry: false })?.isDirectory()
      ? argument
      : undefined;
  if (folder && !/^\/[^:\n]*$/.test(folder))
    throw new OperatorError('Use an export folder whose path has no colon or line break.');
  const input = folder
    ? openExport(join(folder, '_chat.txt'))
    : argument && argument !== '-'
      ? openExport(argument)
      : undefined;
  if (input === undefined && process.stdin.isTTY)
    throw new OperatorError('Give an export file or redirect its contents on stdin.');
  try {
    if (mode === 'live' && values.commit)
      console.error('Committed history can incur provider charges.');
    compose(
      instance,
      config,
      [
        'run',
        '--rm',
        '--no-deps',
        '-T',
        ...(folder ? ['--volume', folder + ':/export:ro'] : []),
        'import',
        ...(folder ? ['--media=/export'] : []),
        ...(values.names ? ['--names'] : []),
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

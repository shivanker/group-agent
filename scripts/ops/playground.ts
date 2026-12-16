import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { OperatorError } from './args.ts';
import { compose, containers, storageMounted } from './compose.ts';
import { checkPrivate } from './config.ts';
import { withServiceLocks } from './lock.ts';

// Read only the active queued texts and captions. The preview process never
// receives the account database, participants, media references or handles.
export function intakeRows(file: string, group: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  const salt = randomBytes(32);
  try {
    db.exec('PRAGMA trusted_schema=OFF; BEGIN');
    if (db.prepare('SELECT group_id FROM account').get()?.group_id !== group)
      throw new OperatorError('Intake belongs to another group.');
    const rows = db
      .prepare(
        `SELECT payload FROM current JOIN outbox USING(event)
      WHERE kind!='delete' ORDER BY timestamp DESC,seq DESC LIMIT 500`,
      )
      .all();
    if (!rows.length) throw new OperatorError('No current intake messages are queued.');
    return rows.reverse().map(({ payload }) => {
      const event = JSON.parse(String(payload));
      if (event.groupId !== group || event.origin !== 'history' || event.replyHandle)
        throw new OperatorError('Only matching intake history can be previewed.');
      return {
        senderId: createHmac('sha256', salt).update(event.senderId).digest('hex'),
        timestamp: event.timestamp,
        forwarded: event.forwarded,
        text: event.text || (event.attachments.length ? '[Media unavailable in intake]' : ''),
      };
    });
  } finally {
    db.close();
  }
}

export async function servePlayground(config: Record<string, string>, intake: boolean) {
  if (!process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY)
    throw new OperatorError('Use an interactive private terminal without redirection.');
  if (containers('live').length || storageMounted('live'))
    throw new OperatorError('Stop live containers before previewing private context.');
  const queued = config.WHATSAPP_TRANSPORT === 'gowa' && config.GOWA_MODE === 'intake';
  if (intake !== queued)
    throw new OperatorError(
      queued ? 'Use --intake for the GOWA intake queue.' : '--intake requires GOWA intake mode.',
    );
  const file = intake ? 'data/live/adapter/gowa/state.sqlite' : 'data/live/core/memory.sqlite';
  const problem =
    (intake && checkPrivate('data/live/adapter/gowa', 'directory')) || checkPrivate(file, 'file');
  if (problem) throw new OperatorError('Missing or unsafe context database. ' + problem);
  if (!intake && ['-journal', '-wal'].some((suffix) => existsSync(file + suffix)))
    throw new OperatorError('Memory needs a clean shutdown before preview.');
  const dir = mkdtempSync('/dev/shm/group-agent-');
  const socket = dir + '/session/http.sock';
  const settings = { dir, context: intake ? dir + '/empty' : resolve(file) };
  const run = (...args: string[]) => compose('live', config, args, undefined, settings);
  const proxy = createServer((client) => {
    const worker = connect(socket);
    const end = () => {
      worker.destroy();
      client.destroy();
    };
    client.on('error', end).on('close', end);
    worker.on('error', end).on('close', end);
    client.pipe(worker).pipe(client);
  });
  proxy.maxConnections = 24;
  let started = false;
  const stopped = Promise.withResolvers<void>();
  const stop = () => stopped.resolve();
  try {
    writeFileSync(dir + '/empty', '', { mode: 0o600 });
    for (const name of ['gate', 'session']) mkdirSync(dir + '/' + name, { mode: 0o700 });
    const key = randomBytes(16).toString('hex');
    writeFileSync(dir + '/token', randomBytes(32).toString('hex'), { mode: 0o600 });
    const rows = withServiceLocks('live', () =>
      intake ? intakeRows(file, config.GROUP_ID!) : undefined,
    );
    writeFileSync(dir + '/session/start.json', JSON.stringify({ key, rows }), { mode: 0o600 });
    for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM'] as const) process.on(signal, stop);
    started = true;
    run(
      'up',
      '--build',
      '--pull',
      'never',
      '--wait',
      '--wait-timeout',
      '90',
      '-d',
      'gate',
      'viewer',
      'playground',
    );
    unlinkSync(dir + '/session/start.json');
    proxy.listen(4666, '127.0.0.1');
    await once(proxy, 'listening');
    console.info(
      'Private playground http://127.0.0.1:4666/ · expires in 30 minutes. Ctrl+C stops it.',
    );
    console.info('Unlock key (keep private)', key);
    const expiry = setTimeout(stop, 30 * 60_000);
    await stopped.promise;
    clearTimeout(expiry);
  } finally {
    proxy.close();
    for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM'] as const) process.off(signal, stop);
    try {
      if (started) run('down');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

import type { DatabaseSync } from 'node:sqlite';
import type { AgentRequest } from '../../shared/agents.ts';
import { openStates, type ApiAnswer, type ApiRequest } from '../../shared/permit.ts';

/** An API request that a member's message led to, or a request to another agent. */
export type ApiCall = ApiAnswer & {
  /** The row here. "id" is the name tool-permit gave the call. */
  row: number;
  /** The event that asked for it. */
  eventId: string;
  request: ApiRequest | AgentRequest;
  time: number;
};

const columns = `c.id,c.request,c.time,c.call,c.status,c.text,e.event_id
  FROM api_calls c JOIN events e ON e.id=c.source`;
const open = `status IN (${openStates.map((state) => `'${state}'`).join()})`;

function apiCall(row: Record<string, unknown>): ApiCall {
  return {
    row: Number(row.id),
    eventId: String(row.event_id),
    request: JSON.parse(String(row.request)),
    time: Number(row.time),
    ...(typeof row.call === 'string' ? { id: row.call } : {}),
    status: String(row.status),
    text: String(row.text),
  };
}

export function readCall(db: DatabaseSync, id: number): ApiCall | undefined {
  const row = db.prepare(`SELECT ${columns} WHERE c.id=?`).get(id);
  return row && apiCall(row);
}

export function readCalls(db: DatabaseSync, job: number): ApiCall[] {
  return db
    .prepare(`SELECT ${columns} WHERE c.source=(SELECT source FROM jobs WHERE id=?) ORDER BY c.id`)
    .all(job)
    .map(apiCall);
}

export function readWaiting(db: DatabaseSync): ApiCall[] {
  return db.prepare(`SELECT ${columns} WHERE c.${open} ORDER BY c.id`).all().map(apiCall);
}

export function startCall(
  db: DatabaseSync,
  job: number,
  request: ApiRequest | AgentRequest,
  now: number,
): number | undefined {
  // What a cancelled or failed job left behind. An outcome still to be posted keeps its call.
  db.prepare(
    `DELETE FROM api_calls WHERE time<? AND NOT ${open} AND id NOT IN (SELECT api_call FROM jobs
     WHERE api_call IS NOT NULL AND status IN ('queued','running'))`,
  ).run(now - 86_400_000);
  const same = readCalls(db, job).filter(
    (call) => JSON.stringify(call.request) === JSON.stringify(request),
  );
  // Only reading again is harmless, and only when the last read is over and was allowed. A
  // question to another agent counts as a read, and a task handed to it as a change.
  const read =
    'agent' in request
      ? request.kind === 'ask'
      : request.method === 'GET' || request.method === 'HEAD';
  if (same.some((call) => !read || call.status !== 'succeeded')) return;
  return Number(
    db
      .prepare('INSERT INTO api_calls(source,request,time) SELECT source,?,? FROM jobs WHERE id=?')
      .run(JSON.stringify(request), now, job).lastInsertRowid,
  );
}

export function answerCall(db: DatabaseSync, id: number, answer: ApiAnswer): void {
  db.prepare('UPDATE api_calls SET call=?,status=?,text=? WHERE id=?').run(
    answer.id ?? null,
    answer.status,
    answer.text,
    id,
  );
}

// The caller supplies the transaction. An edited request still gets its outcome, because the
// request has left. Nobody hears of one whose message was deleted.
export function settleCall(db: DatabaseSync, id: number, answer: ApiAnswer): void {
  if (!readWaiting(db).some((call) => call.row === id)) return;
  answerCall(db, id, answer);
  const queued = db
    .prepare(
      `INSERT INTO jobs(source,kind,priority,api_call)
       SELECT a.id,'outcome',0,c.id FROM api_calls c JOIN events e ON e.id=c.source
       JOIN active a ON a.message_id=e.message_id WHERE c.id=?`,
    )
    .run(id);
  if (!queued.changes) db.prepare('DELETE FROM api_calls WHERE id=?').run(id);
}

// Run inside the transaction that finishes the job. An answer from a service is kept no longer
// than it takes to tell the group. A call that has an outcome to come, or one queued, stays.
export function dropCalls(
  db: DatabaseSync,
  job: { id: number; kind: string; apiCall?: ApiCall },
): void {
  if (job.kind === 'reply')
    db.prepare(
      `DELETE FROM api_calls WHERE source=(SELECT source FROM jobs WHERE id=?) AND NOT ${open}
       AND id NOT IN (SELECT api_call FROM jobs WHERE api_call IS NOT NULL)`,
    ).run(job.id);
  if (job.apiCall) db.prepare('DELETE FROM api_calls WHERE id=?').run(job.apiCall.row);
}

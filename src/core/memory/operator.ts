import type { DatabaseSync } from 'node:sqlite';
import type { Job } from './index.ts';
import { transaction, type Options } from './store.ts';

export type RetryRequest = { commit: boolean; kind?: Exclude<Job['kind'], 'reply'> };

// Use the same allowlist for the summary, preview and commit. Settings may
// have changed since a job was first queued, including across a restart.
const current = 'FROM jobs j JOIN active e ON e.id=j.source';
const eligible = `j.status='failed' AND j.kind=coalesce($kind,j.kind) AND (
  j.kind='consolidate'
  OR (j.kind='embed' AND $embeddings)
  OR (j.kind='attachment' AND ($transcription OR
    json_extract(e.payload,'$.attachments[' || j.attachment || '].kind')!='audio'))
  OR (j.kind='links' AND $pages AND json_extract(e.payload,'$.fromMe')=0
    AND ($historical OR json_extract(e.payload,'$.origin')='live'))
)`;

function filters(options: Options, kind?: RetryRequest['kind']) {
  return {
    $kind: kind ?? null,
    $embeddings: Number(options.embeddings),
    $transcription: Number(options.transcription !== false),
    $pages: Number(options.pages !== false),
    $historical: Number(options.fetchImportedLinks),
  };
}

export function jobSummary(db: DatabaseSync, options: Options) {
  const rows = db
    .prepare(
      `SELECT j.kind,j.status,count(*) AS count,count(*) FILTER (WHERE ${eligible}) AS retryable
       ${current} GROUP BY j.kind,j.status ORDER BY j.kind,j.status`,
    )
    .all(filters(options));
  return {
    counts: rows.map(({ kind, status, count }) => ({
      kind: String(kind),
      status: String(status),
      count: Number(count),
    })),
    retryable: rows.reduce((sum, row) => sum + Number(row.retryable), 0),
  };
}

export function retryFailed(db: DatabaseSync, options: Options, { commit, kind }: RetryRequest) {
  const params = filters(options, kind);
  const selection = `${current} WHERE ${eligible}`;
  if (!commit) {
    const row = db.prepare(`SELECT count(*) AS n ${selection}`).get(params);
    return { eligible: Number(row!.n), retried: 0 };
  }
  return transaction(db, () => {
    // Insert before deleting so SQLite assigns fresh IDs. Reset both retry
    // budgets via defaults without making an old (id,attempt,generation) live.
    const added = db
      .prepare(
        `INSERT INTO jobs(source,kind,attachment,url,priority)
         SELECT j.source,j.kind,j.attachment,j.url,j.priority ${selection} ORDER BY j.id`,
      )
      .run(params);
    const removed = db
      .prepare(`DELETE FROM jobs WHERE id IN (SELECT j.id ${selection})`)
      .run(params);
    if (added.changes !== removed.changes) throw new Error('Incomplete job retry');
    return { eligible: Number(removed.changes), retried: Number(added.changes) };
  });
}

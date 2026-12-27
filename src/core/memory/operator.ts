import type { DatabaseSync } from 'node:sqlite';
import type { Job } from './index.ts';
import { transaction, type Options } from './store.ts';

export type RetryRequest = { commit: boolean; kind?: Exclude<Job['kind'], 'reply'> };

// Use the same allowlist for the summary, preview and commit. Settings may
// have changed since a job was first queued, including across a restart.
const current = 'FROM jobs j JOIN active e ON e.id=j.source';
// A missing media handle or malformed input needs a new source. Keep
// configuration-dependent failures retryable once the operator fixes them.
const terminal = "'too_large','malformed','output_too_large','rpc_410','rpc_413'";
const eligible = `NOT $directTagsOnly AND j.status='failed' AND j.kind=coalesce($kind,j.kind)
  AND coalesce(j.reason,'') NOT IN (${terminal}) AND (
  j.kind IN ('consolidate','memory')
  OR (j.kind='embed' AND $embeddings)
  OR (j.kind='attachment' AND CASE json_extract(e.payload,'$.attachments[' || j.attachment || '].kind')
    WHEN 'audio' THEN $transcription ELSE coalesce(j.reason,'')!='unsupported' END)
  OR (j.kind='links' AND $pages AND json_extract(e.payload,'$.fromMe')=0
    AND ($historical OR json_extract(e.payload,'$.origin')='live'))
)`;

function filters(options: Options, kind?: RetryRequest['kind']) {
  return {
    $kind: kind ?? null,
    $directTagsOnly: Number(!!options.directTagsOnly),
    $embeddings: Number(options.embeddings),
    $transcription: Number(options.transcription !== false),
    $pages: Number(options.pages !== false),
    $historical: Number(options.fetchImportedLinks),
  };
}

export function jobSummary(db: DatabaseSync, options: Options) {
  const rows = db
    .prepare(
      // Only fixed codes may leave the core. Older rows can contain arbitrary text.
      `SELECT j.kind,j.status,count(*) AS count,count(*) FILTER (WHERE ${eligible}) AS retryable,
       CASE WHEN j.status='failed' AND j.reason IN (${terminal},'unsupported','timeout','tool_missing',
         'tool_failed','processing_failed','Interrupted','Context changed','rpc_400','rpc_403',
         'rpc_409','rpc_415','rpc_429','rpc_500','rpc_502','rpc_503') THEN j.reason END AS failure
       ${current} GROUP BY j.kind,j.status,failure ORDER BY j.kind,j.status,failure`,
    )
    .all(filters(options));
  return {
    counts: rows.map(({ kind, status, count, failure }) => ({
      kind: String(kind),
      status: String(status),
      count: Number(count),
      ...(typeof failure === 'string' ? { failure } : {}),
    })),
    retryable: rows.reduce((sum, row) => sum + Number(row.retryable), 0),
  };
}

/**
 * Hands every note that is not on a memory page yet to the pass that files them, including those
 * from before there were pages. One pass queues the next until all are filed.
 */
export function buildPages(db: DatabaseSync, options: Options, commit: boolean) {
  const notes = Number(db.prepare("SELECT count(*) AS n FROM notes WHERE state!='filed'").get()!.n);
  // Direct tags only rules out work that nobody tagged for.
  if (!commit || !notes || options.directTagsOnly) return { notes, queued: false };
  return transaction(db, () => {
    db.exec("UPDATE notes SET state='new' WHERE state='old'");
    const added = db
      .prepare(
        `INSERT INTO jobs(source,kind,priority) SELECT id,'memory',2 FROM active
         WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE kind='memory' AND status IN ('queued','running'))
         ORDER BY timestamp DESC,message_id DESC LIMIT 1`,
      )
      .run();
    return { notes, queued: !!added.changes };
  });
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

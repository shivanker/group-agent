import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { AuditEntry } from '../shared/audit.ts';

type Operation =
  | 'complete'
  | 'upload'
  | 'remove'
  | 'transcribe'
  | 'embed'
  | 'page'
  | 'search'
  | 'github'
  | 'issue'
  | 'api'
  | 'api-check'
  | 'api-list'
  | 'reply-link'
  | 'tunnel'
  | 'rpc';
type Attempt = {
  trace: string;
  component?: AuditEntry['component'];
  operation: Operation;
  method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'CONNECT' | 'CHECK';
  provider?:
    'openai' | 'anthropic' | 'parallel' | 'github' | 'tool-permit' | 'whatsapp' | 'offline';
  model?: string;
  url?: URL;
  source?: string;
  /** What tool-permit is asked to call. "method" is then the method of that request. */
  api?: { connection: string; path: string };
};
type Reason =
  | 'invalid operation'
  | 'not authorized'
  | 'not a public address'
  | 'disallowed destination'
  | 'unapproved URL'
  | 'unsupported response'
  | 'response too large'
  | 'rate limited'
  | 'daily budget used up'
  | 'search disabled'
  | 'page reading disabled'
  | 'provider disabled'
  | 'github disabled'
  | 'repository not configured'
  | 'issues not enabled'
  | 'tool-permit disabled'
  | 'invalid search terms'
  | 'too many redirects'
  | 'unsupported input'
  | 'disallowed reply URL';

export class Denied extends Error {
  readonly reason: Reason;
  recorded = false;
  constructor(reason: Reason) {
    super(reason);
    this.reason = reason;
  }
}
export type Progress = { status: number | null; bytesIn: number; bytesOut: number };
export const newTrace = () => randomBytes(16).toString('hex');

function destination(attempt: Attempt) {
  // The path may itself contain a signed value, file ID, phone or chat title.
  if (!attempt.url) return 'local policy';
  if (attempt.operation === 'tunnel') return attempt.url.host + ':443';
  // The query can hold a value that someone searched for. The path says what was asked.
  const { api } = attempt;
  if (api)
    return `${attempt.url.host} → ${api.connection} ${api.path.split('?')[0]!.slice(0, 300)}`;
  return attempt.url.origin + '/…';
}

export class Audit {
  readonly #db: DatabaseSync;
  readonly #retentionMs: number;
  #pruneAt = 0;
  constructor(path: string, days: number) {
    if (!Number.isInteger(days) || days < 1 || days > 3650)
      throw new Error('Invalid audit retention');
    this.#retentionMs = days * 86_400_000;
    const db = (this.#db = new DatabaseSync(path));
    db.exec(`
      PRAGMA busy_timeout=3000;
      PRAGMA journal_mode=WAL;
      PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        time INTEGER NOT NULL, trace TEXT NOT NULL, component TEXT NOT NULL,
        operation TEXT NOT NULL, provider TEXT, model TEXT, destination TEXT NOT NULL,
        method TEXT NOT NULL, decision TEXT NOT NULL, reason TEXT NOT NULL,
        status INTEGER, durationMs INTEGER NOT NULL, bytesIn INTEGER NOT NULL, bytesOut INTEGER NOT NULL, source TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS timeline ON audit(time);
      CREATE INDEX IF NOT EXISTS traces ON audit(trace);
      UPDATE audit SET decision='failed',reason='interrupted' WHERE reason IN ('connecting','connected');
    `);
    this.prune();
  }
  prune(now = Date.now()) {
    if (now < this.#pruneAt) return;
    this.#db
      .prepare(
        `DELETE FROM audit WHERE time+durationMs < ?
       AND reason NOT IN ('connecting','connected')`,
      )
      .run(now - this.#retentionMs);
    this.#pruneAt = now + 3600_000;
  }
  // Commit the attempt before DNS or network access. A full or unwritable
  // audit volume therefore fails closed, and a crash leaves evidence.
  begin(attempt: Attempt) {
    this.prune();
    const start = performance.now();
    const id = this.#db
      .prepare(
        `INSERT INTO audit
      (time,trace,component,operation,provider,model,destination,method,decision,reason,durationMs,bytesIn,bytesOut,source)
      VALUES(?,?,?,?,?,?,?,?,'allowed','connecting',0,0,0,?)`,
      )
      .run(
        Date.now(),
        attempt.trace,
        attempt.component ?? 'core',
        attempt.operation,
        attempt.provider ?? null,
        attempt.model ?? null,
        destination(attempt),
        attempt.method,
        attempt.source ?? null,
      ).lastInsertRowid;
    const progress: Progress = { status: null, bytesIn: 0, bytesOut: 0 };
    const update = (decision: AuditEntry['decision'], reason: string) => {
      this.#db
        .prepare(
          `UPDATE audit SET decision=?,reason=?,status=?,durationMs=?,bytesIn=?,bytesOut=? WHERE id=?`,
        )
        .run(
          decision,
          reason,
          progress.status,
          Math.round(performance.now() - start),
          progress.bytesIn,
          progress.bytesOut,
          id,
        );
    };
    return {
      progress,
      connected: () => update('allowed', 'connected'),
      done: () =>
        update(
          'allowed',
          attempt.operation === 'tunnel'
            ? 'connection closed'
            : attempt.operation === 'page' || attempt.operation === 'reply-link'
              ? 'approved URL'
              : 'configured operation',
        ),
      failed: (error: unknown) => {
        if (error instanceof Denied) {
          update('blocked', error.reason);
          error.recorded = true;
        } else update('failed', 'operation failed');
      },
    };
  }
  async track<T>(attempt: Attempt, run: (progress: Progress) => Promise<T>): Promise<T> {
    const row = this.begin(attempt);
    try {
      const result = await run(row.progress);
      row.done();
      return result;
    } catch (error) {
      row.failed(error);
      throw error;
    }
  }
  blocked(
    component: AuditEntry['component'],
    operation: Operation = 'rpc',
    trace = newTrace(),
    reason: Reason = 'not authorized',
  ) {
    const error = new Denied(reason);
    this.begin({ component, trace, operation, method: 'CHECK' }).failed(error);
    return error;
  }
  close() {
    this.#db.close();
  }
}

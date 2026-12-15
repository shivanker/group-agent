import { DatabaseSync, constants } from 'node:sqlite';
import { existsSync } from 'node:fs';
import type { AuditRecord } from '../shared/audit.ts';
import {
  COLUMNS,
  SELECT_COLUMNS,
  UNFINISHED_REASONS,
  buildWhere,
  type Filters,
  type Page,
  type SqlParam,
} from './query.ts';

/** Most records returned for one trace. */
export const TRACE_LIMIT = 500;
/** Rows scanned, newest first, when counting outcomes for a filter. */
export const SUMMARY_WINDOW = 10_000;
/** Recent rows sampled to suggest providers and destinations. */
export const FACET_WINDOW = 5_000;
export const FACET_LIMIT = 100;
/** Most unfinished records a live poll reports, newest first, from the newest SUMMARY_WINDOW. */
export const PENDING_LIMIT = 100;

export class Unavailable extends Error {}

export type Summary = {
  counts: Record<AuditRecord['decision'], number>;
  total: number;
  /** True when more than SUMMARY_WINDOW records match and counts cover only the newest ones. */
  capped: boolean;
};

/** A record's current state and whether it passes the poll's filters. */
export type Current = { record: AuditRecord; matches: boolean };

export type Updates = {
  /** Matching records newer than `after`, as `list` returns them. */
  records: AuditRecord[];
  hasMore: boolean;
  /** Watched records plus recent unfinished ones, newest first, whether or not they match. */
  current: Current[];
  /** Watched IDs that are no longer in the table. */
  gone: number[];
};

export type Meta = {
  providers: string[];
  destinations: string[];
  newest: { id: number; time: number } | null;
};

const READ_ONLY_ACTIONS = new Set([
  // BEGIN and COMMIT only pin one snapshot for a multi-query read; query_only still refuses writes.
  constants.SQLITE_TRANSACTION,
  constants.SQLITE_SELECT,
  constants.SQLITE_READ,
  constants.SQLITE_FUNCTION,
]);

function toRecord(row: Record<string, unknown>): AuditRecord {
  const num = (v: unknown) => Number(v);
  const str = (v: unknown) => String(v ?? '');
  const opt = (v: unknown) => (v === null || v === undefined ? null : String(v));
  return {
    id: num(row.id),
    time: num(row.time),
    trace: str(row.trace),
    component: str(row.component) as AuditRecord['component'],
    operation: str(row.operation),
    provider: opt(row.provider),
    model: opt(row.model),
    destination: str(row.destination),
    method: str(row.method),
    decision: str(row.decision) as AuditRecord['decision'],
    reason: str(row.reason),
    status: row.status === null || row.status === undefined ? null : num(row.status),
    durationMs: num(row.durationMs),
    bytesIn: num(row.bytesIn),
    bytesOut: num(row.bytesOut),
    source: opt(row.source),
  };
}

/**
 * Read-only access to the audit database. The connection opens lazily, so the viewer can start
 * before the gate has created the file, and reopens after an error in case the file was rotated.
 */
export class AuditStore {
  readonly #path: string;
  #db: DatabaseSync | null = null;

  constructor(path: string) {
    this.#path = path;
  }

  #open(): DatabaseSync {
    if (this.#db) return this.#db;
    if (!existsSync(this.#path))
      throw new Unavailable('The audit database has not been created yet.');
    let db: DatabaseSync;
    try {
      db = new DatabaseSync(this.#path, { readOnly: true, timeout: 1000 });
    } catch {
      throw new Unavailable('The audit database could not be opened.');
    }
    try {
      db.enableDefensive(true);
      db.exec('PRAGMA query_only = ON');
      const columns = new Set(
        db
          .prepare(`SELECT name FROM pragma_table_info('audit')`)
          .all()
          .map((r) => String(r.name)),
      );
      if (columns.size === 0) throw new Unavailable('The audit database has no audit table yet.');
      const missing = COLUMNS.filter((c) => !columns.has(c));
      if (missing.length)
        throw new Unavailable(`The audit table is missing columns: ${missing.join(', ')}.`);
      // From here on SQLite itself refuses anything but reads.
      db.setAuthorizer((action) =>
        READ_ONLY_ACTIONS.has(action) ? constants.SQLITE_OK : constants.SQLITE_DENY,
      );
    } catch (error) {
      db.close();
      if (error instanceof Unavailable) throw error;
      throw new Unavailable('The audit database could not be read.');
    }
    this.#db = db;
    return db;
  }

  #run<T>(fn: (db: DatabaseSync) => T): T {
    const db = this.#open();
    try {
      return fn(db);
    } catch (error) {
      this.close();
      if (error instanceof Unavailable) throw error;
      throw new Unavailable('The audit database could not be read.');
    }
  }

  #all(db: DatabaseSync, sql: string, params: SqlParam[]): Record<string, unknown>[] {
    return db.prepare(sql).all(...params) as Record<string, unknown>[];
  }

  list(filters: Filters, page: Page): { records: AuditRecord[]; hasMore: boolean } {
    return this.#run((db) => {
      const where = buildWhere(filters, page);
      const rows = this.#all(
        db,
        `SELECT ${SELECT_COLUMNS} FROM audit ${where.sql} ORDER BY "id" DESC LIMIT ?`,
        [...where.params, page.limit + 1],
      );
      return {
        records: rows.slice(0, page.limit).map(toRecord),
        hasMore: rows.length > page.limit,
      };
    });
  }

  /**
   * One live poll, read from a single snapshot so new and changed records agree. The gate updates
   * a row in place until it finishes, so a client sends the unfinished IDs it shows (`watch`) and
   * gets their current state, plus recent unfinished rows that may start to match its filters.
   */
  updates(filters: Filters, after: number, limit: number, watch: number[]): Updates {
    return this.#run((db) => {
      db.exec('BEGIN');
      try {
        const where = buildWhere(filters, { before: null, after });
        const fresh = this.#all(
          db,
          `SELECT ${SELECT_COLUMNS} FROM audit ${where.sql} ORDER BY "id" DESC LIMIT ?`,
          [...where.params, limit + 1],
        );
        const pending = this.#all(
          db,
          `SELECT ${SELECT_COLUMNS} FROM (
             SELECT * FROM audit ORDER BY "id" DESC LIMIT ?
           ) WHERE "reason" IN (${UNFINISHED_REASONS.map(() => '?').join(', ')})
           ORDER BY "id" DESC LIMIT ?`,
          [SUMMARY_WINDOW, ...UNFINISHED_REASONS, PENDING_LIMIT],
        );
        const watched = watch.length
          ? this.#all(
              db,
              `SELECT ${SELECT_COLUMNS} FROM audit WHERE "id" IN (${watch.map(() => '?').join(', ')})`,
              watch,
            )
          : [];
        const byId = new Map<number, AuditRecord>();
        for (const row of [...pending, ...watched]) {
          const record = toRecord(row);
          byId.set(record.id, record);
        }
        const ids = [...byId.keys()];
        const all = buildWhere(filters);
        const matching = new Set(
          ids.length
            ? this.#all(
                db,
                `SELECT "id" FROM audit ${all.sql ? `${all.sql} AND` : 'WHERE'}
                 "id" IN (${ids.map(() => '?').join(', ')})`,
                [...all.params, ...ids],
              ).map((row) => Number(row.id))
            : [],
        );
        return {
          records: fresh.slice(0, limit).map(toRecord),
          hasMore: fresh.length > limit,
          current: [...byId.values()]
            .sort((a, b) => b.id - a.id)
            .map((record) => ({ record, matches: matching.has(record.id) })),
          gone: watch.filter((id) => !byId.has(id)),
        };
      } finally {
        db.exec('COMMIT');
      }
    });
  }

  get(id: number): AuditRecord | null {
    return this.#run((db) => {
      const row = this.#all(db, `SELECT ${SELECT_COLUMNS} FROM audit WHERE "id" = ?`, [id])[0];
      return row ? toRecord(row) : null;
    });
  }

  trace(trace: string): { records: AuditRecord[]; truncated: boolean } {
    return this.#run((db) => {
      const rows = this.#all(
        db,
        `SELECT ${SELECT_COLUMNS} FROM audit WHERE "trace" = ? ORDER BY "time", "id" LIMIT ?`,
        [trace, TRACE_LIMIT + 1],
      );
      return {
        records: rows.slice(0, TRACE_LIMIT).map(toRecord),
        truncated: rows.length > TRACE_LIMIT,
      };
    });
  }

  summary(filters: Filters): Summary {
    return this.#run((db) => {
      const where = buildWhere(filters);
      const rows = this.#all(
        db,
        `SELECT "decision" AS decision, COUNT(*) AS n FROM (
           SELECT "decision" FROM audit ${where.sql} ORDER BY "id" DESC LIMIT ?
         ) GROUP BY "decision"`,
        [...where.params, SUMMARY_WINDOW + 1],
      );
      const counts = { allowed: 0, blocked: 0, failed: 0 };
      let total = 0;
      for (const row of rows) {
        const n = Number(row.n);
        total += n;
        if (row.decision === 'allowed' || row.decision === 'blocked' || row.decision === 'failed')
          counts[row.decision] += n;
      }
      const capped = total > SUMMARY_WINDOW;
      return { counts, total: Math.min(total, SUMMARY_WINDOW), capped };
    });
  }

  meta(): Meta {
    return this.#run((db) => {
      const facet = (column: 'provider' | 'destination') =>
        this.#all(
          db,
          `SELECT "${column}" AS v FROM (
             SELECT "${column}" FROM audit ORDER BY "id" DESC LIMIT ?
           ) WHERE "${column}" IS NOT NULL AND "${column}" != ''
           GROUP BY "${column}" ORDER BY COUNT(*) DESC, "${column}" LIMIT ?`,
          [FACET_WINDOW, FACET_LIMIT],
        ).map((r) => String(r.v));
      const newest = this.#all(
        db,
        `SELECT "id", "time" FROM audit ORDER BY "id" DESC LIMIT 1`,
        [],
      )[0];
      return {
        providers: facet('provider').sort((a, b) => a.localeCompare(b)),
        destinations: facet('destination'),
        newest: newest ? { id: Number(newest.id), time: Number(newest.time) } : null,
      };
    });
  }

  close(): void {
    const db = this.#db;
    this.#db = null;
    if (db?.isOpen) db.close();
  }
}

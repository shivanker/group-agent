// Types for live.js, which the browser loads as is.
import type { AuditRecord } from '../../shared/audit.ts';

export declare const UNFINISHED_REASONS: readonly string[];
export declare const WATCH_LIMIT: number;
export declare const PENDING_LIMIT: number;

export declare function isUnfinished(record: AuditRecord): boolean;
export declare function sameState(a: AuditRecord, b: AuditRecord): boolean;

export declare class Pending {
  readonly size: number;
  get(id: number): AuditRecord | undefined;
  note(records: AuditRecord[]): void;
  forget(ids: number[]): void;
  take(): number[];
}

export type Reply = {
  records: AuditRecord[];
  current: { record: AuditRecord; matches: boolean }[];
  gone: number[];
};

export declare function reconcile(
  records: AuditRecord[],
  hasMore: boolean,
  reply: Reply,
  pending: Pending,
): {
  records: AuditRecord[];
  added: AuditRecord[];
  changed: AuditRecord[];
  removed: number[];
  events: AuditRecord[];
};

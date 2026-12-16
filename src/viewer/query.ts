import type { AuditRecord } from '../shared/audit.ts';

export const COMPONENTS = ['core', 'adapter', 'gate', 'playground'] as const;
export const DECISIONS = ['allowed', 'blocked', 'failed'] as const;

export const DEFAULT_LIMIT = 100;
export const MAX_LIMIT = 200;
export const MAX_TEXT = 200;
export const MAX_TERMS = 8;
export const MAX_PROVIDERS = 16;
/** Most record IDs a live poll may ask about at once. */
export const MAX_WATCH = 50;

/**
 * Reasons the gate writes while a request is still open (see `src/gate/audit.ts`). It rewrites the
 * row in place when the request ends, so these are the only records whose fields change.
 */
export const UNFINISHED_REASONS = ['connecting', 'connected'] as const;

export type Component = AuditRecord['component'];
export type Decision = AuditRecord['decision'];

export type Filters = {
  terms: string[];
  components: Component[];
  decisions: Decision[];
  /** `null` selects records without a provider. */
  providers: (string | null)[];
  destination: string | null;
  trace: string | null;
  from: number | null;
  to: number | null;
};

export type Page = { before: number | null; after: number | null; limit: number };

export class BadRequest extends Error {}

export type SqlParam = string | number | null;
export type Where = { sql: string; params: SqlParam[] };

/** Columns read from the `audit` table, in `AuditRecord` order. */
export const COLUMNS = [
  'id',
  'time',
  'trace',
  'component',
  'operation',
  'provider',
  'model',
  'destination',
  'method',
  'decision',
  'reason',
  'status',
  'durationMs',
  'bytesIn',
  'bytesOut',
  'source',
] as const satisfies readonly (keyof AuditRecord)[];

export const SELECT_COLUMNS = COLUMNS.map((c) => `"${c}"`).join(', ');

const SEARCHED = [
  'operation',
  'destination',
  'reason',
  'trace',
  'provider',
  'model',
  'method',
  'source',
  'component',
  'decision',
];

const INTEGER = /^\d{1,15}$/;

function text(params: URLSearchParams, key: string): string | null {
  const values = params.getAll(key);
  if (values.length > 1) throw new BadRequest(`${key} may be given once`);
  const value = values[0]?.trim();
  if (!value) return null;
  if (value.length > MAX_TEXT) throw new BadRequest(`${key} is too long`);
  return value;
}

function integer(params: URLSearchParams, key: string): number | null {
  const value = text(params, key);
  if (value === null) return null;
  if (!INTEGER.test(value)) throw new BadRequest(`${key} must be a non-negative integer`);
  return Number(value);
}

function members<T extends string>(
  params: URLSearchParams,
  key: string,
  allowed: readonly T[],
): T[] {
  const out = new Set<T>();
  for (const value of params.getAll(key)) {
    if (!(allowed as readonly string[]).includes(value)) throw new BadRequest(`unknown ${key}`);
    out.add(value as T);
  }
  return [...out];
}

export function parseFilters(params: URLSearchParams): Filters {
  const q = text(params, 'q');
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];
  if (terms.length > MAX_TERMS) throw new BadRequest(`q may have at most ${MAX_TERMS} terms`);

  const rawProviders = params.getAll('provider');
  if (rawProviders.length > MAX_PROVIDERS) throw new BadRequest('too many providers');
  const providers = [
    ...new Set(
      rawProviders.map((p) => {
        if (p.length > MAX_TEXT) throw new BadRequest('provider is too long');
        return p === '' ? null : p;
      }),
    ),
  ];

  const from = integer(params, 'from');
  const to = integer(params, 'to');
  if (from !== null && to !== null && from > to) throw new BadRequest('from must not be after to');

  return {
    terms,
    components: members(params, 'component', COMPONENTS),
    decisions: members(params, 'decision', DECISIONS),
    providers,
    destination: text(params, 'destination'),
    trace: text(params, 'trace'),
    from,
    to,
  };
}

export function parsePage(params: URLSearchParams): Page {
  const before = integer(params, 'before');
  const after = integer(params, 'after');
  if (before !== null && after !== null) throw new BadRequest('use before or after, not both');
  const limit = integer(params, 'limit') ?? DEFAULT_LIMIT;
  if (limit < 1 || limit > MAX_LIMIT) throw new BadRequest(`limit must be 1-${MAX_LIMIT}`);
  return { before, after, limit };
}

/** Parses `watch=1,2,3`: the unfinished records a live client already shows and wants re-read. */
export function parseWatch(params: URLSearchParams): number[] {
  const values = params.getAll('watch');
  if (values.length > 1) throw new BadRequest('watch may be given once');
  const value = values[0]?.trim();
  if (!value) return [];
  const parts = value.split(',');
  if (parts.length > MAX_WATCH) throw new BadRequest(`watch may list at most ${MAX_WATCH} IDs`);
  return [
    ...new Set(
      parts.map((part) => {
        if (!INTEGER.test(part)) throw new BadRequest('watch must list non-negative integers');
        return Number(part);
      }),
    ),
  ];
}

/** Escapes LIKE wildcards so user text only ever matches literally. */
export function likeContains(value: string): string {
  return `%${value.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

export function buildWhere(filters: Filters, page?: Pick<Page, 'before' | 'after'>): Where {
  const clauses: string[] = [];
  const params: SqlParam[] = [];
  const any = (column: string, values: SqlParam[]) => {
    if (values.length === 0) return;
    const parts: string[] = [];
    const nonNull = values.filter((v) => v !== null);
    if (nonNull.length > 0) {
      parts.push(`"${column}" IN (${nonNull.map(() => '?').join(', ')})`);
      params.push(...nonNull);
    }
    if (nonNull.length !== values.length) parts.push(`"${column}" IS NULL`);
    clauses.push(parts.length === 1 ? parts[0]! : `(${parts.join(' OR ')})`);
  };

  any('component', filters.components);
  any('decision', filters.decisions);
  any('provider', filters.providers);
  if (filters.trace !== null) {
    clauses.push('"trace" = ?');
    params.push(filters.trace);
  }
  if (filters.destination !== null) {
    clauses.push(`"destination" LIKE ? ESCAPE '\\'`);
    params.push(likeContains(filters.destination));
  }
  if (filters.from !== null) {
    clauses.push('"time" >= ?');
    params.push(filters.from);
  }
  if (filters.to !== null) {
    clauses.push('"time" <= ?');
    params.push(filters.to);
  }
  for (const term of filters.terms) {
    const pattern = likeContains(term);
    const columns = SEARCHED.map((c) => `"${c}" LIKE ? ESCAPE '\\'`);
    columns.push(`CAST("status" AS TEXT) = ?`);
    clauses.push(`(${columns.join(' OR ')})`);
    params.push(...SEARCHED.map(() => pattern), term);
  }
  if (page?.before != null) {
    clauses.push('"id" < ?');
    params.push(page.before);
  }
  if (page?.after != null) {
    clauses.push('"id" > ?');
    params.push(page.after);
  }
  return { sql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

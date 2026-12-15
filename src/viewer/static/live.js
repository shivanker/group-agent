// Pure helpers for merging live polls into the loaded timeline. No DOM here, so tests can run it.

/**
 * Reasons the gate writes while a request is still open. It rewrites the row in place when the
 * request ends, so only these records can change. Keep in step with `UNFINISHED_REASONS` in
 * `src/viewer/query.ts`.
 */
export const UNFINISHED_REASONS = ['connecting', 'connected'];
/** Most IDs one poll asks about; the server refuses more. */
export const WATCH_LIMIT = 50;
/** Most unfinished records the client remembers between polls. */
export const PENDING_LIMIT = 500;

/** Fields the gate may change after it first writes a record. */
const MUTABLE = ['decision', 'reason', 'status', 'durationMs', 'bytesIn', 'bytesOut'];

export const isUnfinished = (record) => UNFINISHED_REASONS.includes(record.reason);

export const sameState = (a, b) => MUTABLE.every((key) => a[key] === b[key]);

/**
 * Last-seen state of every unfinished record the client knows about, in the table or not (the
 * open detail, trace steps, rows outside the filters). Each poll re-reads some of them.
 */
export class Pending {
  /** @type {Map<number, object>} */
  #records = new Map();

  get size() {
    return this.#records.size;
  }

  get(id) {
    return this.#records.get(id);
  }

  /** Remembers unfinished records and forgets finished ones. */
  note(records) {
    for (const record of records) {
      if (!isUnfinished(record)) {
        this.#records.delete(record.id);
        continue;
      }
      this.#records.set(record.id, record);
      // Past the cap, forget the record asked about least recently.
      if (this.#records.size > PENDING_LIMIT)
        this.#records.delete(this.#records.keys().next().value);
    }
  }

  forget(ids) {
    for (const id of ids) this.#records.delete(id);
  }

  /**
   * IDs for the next poll, at most WATCH_LIMIT. Asked IDs move to the back, so when more are
   * pending than one poll can carry, successive polls cover them all in turn.
   */
  take() {
    const ids = [];
    for (const id of this.#records.keys()) {
      if (ids.length === WATCH_LIMIT) break;
      ids.push(id);
    }
    for (const id of ids) {
      const record = this.#records.get(id);
      this.#records.delete(id);
      this.#records.set(id, record);
    }
    return ids;
  }
}

/**
 * Merges one `/api/updates` reply into `records` (newest first). Rows that stop matching leave;
 * changed rows are replaced; rows that start matching join if they fall inside the loaded window.
 * Older ones are left for "Load older", so paging stays intact.
 *
 * `events` lists every record in the reply that is new to the client or differs from what it last
 * saw, matching or not, so callers can refresh an open detail, trace or summary that shows it.
 *
 * @param {object[]} records loaded rows, newest first
 * @param {boolean} hasMore whether older matching rows exist beyond `records`
 * @param {{ records: object[], current: { record: object, matches: boolean }[], gone: number[] }} reply
 * @param {Pending} pending
 */
export function reconcile(records, hasMore, reply, pending) {
  const loaded = new Map(records.map((r) => [r.id, r]));
  const oldest = records.at(-1)?.id ?? 0;
  /** @type {Map<number, { record: object, matches: boolean } | null>} */
  const incoming = new Map();
  for (const record of reply.records) incoming.set(record.id, { record, matches: true });
  // `current` comes from the same snapshot, so it agrees with `records` where they overlap.
  for (const entry of reply.current) incoming.set(entry.record.id, entry);
  for (const id of reply.gone) incoming.set(id, null);

  const added = [];
  const changed = [];
  const removed = [];
  const events = [];
  for (const [id, next] of incoming) {
    const shown = loaded.get(id);
    const seen = shown ?? pending.get(id);
    if (next && (!seen || !sameState(seen, next.record))) events.push(next.record);
    if (!next?.matches) {
      if (shown) {
        loaded.delete(id);
        removed.push(id);
      }
    } else if (shown) {
      if (!sameState(shown, next.record)) {
        loaded.set(id, next.record);
        changed.push(next.record);
      }
    } else if (!hasMore || id > oldest) {
      loaded.set(id, next.record);
      added.push(next.record);
    }
  }
  pending.forget(reply.gone);
  pending.note([...incoming.values()].flatMap((next) => (next ? [next.record] : [])));
  return {
    records: [...loaded.values()].sort((a, b) => b.id - a.id),
    added,
    changed,
    removed,
    events,
  };
}

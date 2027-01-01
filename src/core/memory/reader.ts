import type { DatabaseSync } from 'node:sqlite';
import type { ChatEvent } from '../../shared/event.ts';
import { readLoose, readNotes, type DatedNote, type Note, type NumberedNote } from './notes.ts';
import { readPages, type Page } from './pages.ts';
import {
  readPastPreferences,
  readPreferences,
  type List,
  type PastPreference,
  type Preference,
} from './preferences.ts';
import { find, within, type Scope } from './search.ts';

export type { Scope };

const day = 24 * 3600_000;

export type Passage = {
  event: ChatEvent;
  /** The sender's display name, when an import supplied one. */
  name?: string;
  derived: { text: string; path: string }[];
  pending: number;
  failed: number;
};

export class MemoryReader {
  readonly #db: DatabaseSync;
  readonly #embeddingModel?: string;

  constructor(db: DatabaseSync, embeddingModel?: string) {
    this.#db = db;
    this.#embeddingModel = embeddingModel;
  }

  close(): void {
    this.#db.close();
  }

  notes(): Note[] {
    return readNotes(this.#db).map(({ id: _id, time: _time, ...note }) => note);
  }

  /** The notes, newest first, each with the time of the newest message it cites. */
  datedNotes(): DatedNote[] {
    return readNotes(this.#db);
  }

  /** The newest notes that are not on a memory page yet. */
  looseNotes(): DatedNote[] {
    return readLoose(this.#db);
  }

  /** The oldest notes that a pass over the memory pages has yet to deal with. */
  unfiled(limit: number): NumberedNote[] {
    return readNotes(this.#db, `WHERE state='new' ORDER BY n.id LIMIT ${limit}`);
  }

  /** What the agent knows, by topic. */
  pages(): Page[] {
    return readPages(this.#db);
  }

  /** How members want the agent to talk now, oldest first. */
  preferences(): Preference[] {
    return readPreferences(this.#db);
  }

  /** Every entry a list ever had, newest first. */
  pastPreferences(list: List): PastPreference[] {
    return readPastPreferences(this.#db, list);
  }

  search(query: string, vector?: number[], limit = 12, scope: Scope = {}): Passage[] {
    return find(
      this.#db,
      query,
      this.#embeddingModel !== undefined ? vector : undefined,
      limit,
      this.#embeddingModel ?? 'default',
      scope,
    ).map((id) => this.get(id)!);
  }

  /** How many messages are held and when the first and the last were written. */
  span(): { messages: number; first?: number; last?: number } {
    const row = this.#db
      .prepare('SELECT count(*) AS n,min(timestamp) AS first,max(timestamp) AS last FROM active')
      .get()!;
    return {
      messages: Number(row.n),
      ...(row.n ? { first: Number(row.first), last: Number(row.last) } : {}),
    };
  }

  /** Messages in the order they were written, for reading a period until a page is full. */
  *between(scope: Scope): Generator<Passage> {
    const [where, values] = within(this.#db, scope);
    const rows = this.#db
      .prepare(`SELECT message_id FROM active e WHERE 1${where} ORDER BY timestamp,message_id`)
      .all(...values);
    for (const row of rows) yield this.get(String(row.message_id))!;
  }

  get(messageId: string): Passage | undefined {
    const row = this.#db.prepare('SELECT id,payload FROM active WHERE message_id=?').get(messageId);
    if (!row) return;
    const passage: Passage = {
      event: JSON.parse(String(row.payload)),
      derived: [],
      pending: 0,
      failed: 0,
    };
    const member = this.#db
      .prepare('SELECT name FROM members WHERE sender=?')
      .get(passage.event.senderId);
    if (member) passage.name = String(member.name);
    const items = this.#db
      .prepare(
        `SELECT status,text,path FROM jobs
      WHERE source=? AND kind IN ('attachment','links') ORDER BY id`,
      )
      .all(row.id!);
    for (const item of items) {
      if (item.status === 'queued' || item.status === 'running') passage.pending++;
      if (item.status === 'failed') passage.failed++;
      if (typeof item.text === 'string')
        passage.derived.push({ text: item.text, path: String(item.path) });
    }
    return passage;
  }

  /**
   * The chat around a time, oldest first: what was written from 24 hours before it on, or the
   * newest 20 messages when those are more. Nothing is older than 48 hours before it.
   */
  lately(time: number, exclude: string[] = []): Passage[] {
    return this.#db
      .prepare(
        `SELECT message_id,timestamp FROM active
         WHERE timestamp>=? AND message_id NOT IN (SELECT value FROM json_each(?))
         ORDER BY timestamp DESC,message_id DESC`,
      )
      .all(time - 2 * day, JSON.stringify(exclude))
      .filter((row, index) => index < 20 || Number(row.timestamp) >= time - day)
      .map((row) => this.get(String(row.message_id))!)
      .reverse();
  }

  recent(limit: number): Passage[] {
    if (!Number.isSafeInteger(limit) || limit <= 0) return [];
    return this.#db
      .prepare(`SELECT message_id FROM active ORDER BY timestamp DESC,message_id DESC LIMIT ?`)
      .all(limit)
      .map((row) => this.get(String(row.message_id))!);
  }
}

import type { DatabaseSync } from 'node:sqlite';
import type { ChatEvent } from '../../shared/event.ts';
import { readNotes, type Note } from './notes.ts';
import { find } from './search.ts';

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
    return readNotes(this.#db);
  }

  search(query: string, vector?: number[], limit = 12): Passage[] {
    return find(
      this.#db,
      query,
      this.#embeddingModel !== undefined ? vector : undefined,
      limit,
      this.#embeddingModel ?? 'default',
    ).map((id) => this.get(id)!);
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

  recent(limit: number): Passage[] {
    if (!Number.isSafeInteger(limit) || limit <= 0) return [];
    return this.#db
      .prepare(`SELECT message_id FROM active ORDER BY timestamp DESC,message_id DESC LIMIT ?`)
      .all(limit)
      .map((row) => this.get(String(row.message_id))!);
  }
}

import type { DatabaseSync } from 'node:sqlite';
import {
  eventSchema,
  id,
  isDirectTag,
  type Attachment,
  type ChatEvent,
} from '../../shared/event.ts';
import { postedUrls } from '../../shared/links.ts';
import { projectNotes, readNotes, saveNotes, type Note } from './notes.ts';
import { jobSummary, retryFailed, type RetryRequest } from './operator.ts';
import { find, indexPassage, unitVector } from './search.ts';
import { contextRetryMs, maxAttempts, openStore, transaction, type Options } from './store.ts';

export type { Note };

export type Job = {
  id: number;
  kind: 'attachment' | 'links' | 'embed' | 'reply' | 'consolidate';
  event: ChatEvent;
  attachment?: Attachment;
  url?: string;
  attempts: number;
  generation: number;
};

export type Passage = {
  event: ChatEvent;
  derived: { text: string; path: string }[];
  pending: number;
  failed: number;
};

function normalize(text: string) {
  return text.trim().replace(/\s+/gu, ' ');
}

export class Memory {
  readonly #db: DatabaseSync;
  readonly #options: Options;
  #refreshNotes = false;

  constructor(options: Options) {
    this.#options = { ...options };
    id.parse(options.groupId);
    this.#db = openStore(this.#options);
    try {
      projectNotes(this.#db, options.dataDir);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close(): void {
    this.#db.close();
  }

  // Only a live claim can register dependencies. A late tool result from
  // a previous attempt must never change what a subsequent attempt observes.
  observe(job: Job, event: ChatEvent): void {
    if (job.event.groupId !== this.#options.groupId || event.groupId !== this.#options.groupId)
      throw new Error('Wrong group');
    this.#db
      .prepare(
        `INSERT OR IGNORE INTO observed(job,revision)
      SELECT id,? FROM jobs WHERE id=? AND status='running' AND attempts=? AND generation=?
      AND kind IN ('reply','consolidate')`,
      )
      .run(event.eventId, job.id, job.attempts, job.generation);
  }

  #invalidateReaders(revision: string) {
    const readers = this.#db
      .prepare(
        `SELECT j.id,j.kind,j.generation FROM jobs j
      JOIN observed o ON o.job=j.id WHERE o.revision=?`,
      )
      .all(revision);
    for (const row of readers) {
      const delay = contextRetryMs[Number(row.generation)];
      // Keep processing failures and changes of evidence on separate budgets.
      // After the last change only a fixed reply is eligible, never a new model call.
      const failed = delay === undefined && row.kind === 'consolidate';
      this.#db
        .prepare(
          `UPDATE jobs SET status=?,generation=generation+1,attempts=attempts-1,
        ready=?,reason='Context changed' WHERE id=?`,
        )
        .run(failed ? 'failed' : 'queued', Date.now() + (delay ?? 0), row.id!);
    }
  }

  // Compare against originals (including revised ones) to flag ambiguous imports.
  overlaps(timestamp: number, text: string): boolean {
    const rows = this.#db
      .prepare(
        `SELECT payload FROM events WHERE kind='message'
      AND timestamp BETWEEN ? AND ?`,
      )
      .iterate(timestamp - 60_000, timestamp + 60_000);
    const wanted = normalize(text);
    for (const { payload } of rows) {
      const event: ChatEvent = JSON.parse(String(payload));
      if (event.origin !== 'import' && normalize(event.text) === wanted) return true;
    }
    return false;
  }

  ingest(input: ChatEvent): boolean {
    const event = eventSchema.parse(input);
    if (event.groupId !== this.#options.groupId) throw new Error('Wrong group');
    const db = this.#db;
    const accepted = transaction(db, () => {
      const { eventId, messageId, kind, timestamp } = event;
      const result = db
        .prepare(
          `INSERT OR IGNORE INTO events(event_id,message_id,kind,timestamp,payload)
        VALUES(?,?,?,?,?)`,
        )
        .run(eventId, messageId, kind, timestamp, JSON.stringify(event));
      if (!result.changes) return false;
      const source = Number(result.lastInsertRowid);
      const old = db
        .prepare('SELECT id,kind,timestamp,event_id FROM events WHERE message_id=? AND head=1')
        .get(messageId);
      // Deletions are terminal. Edits outrank a delayed original. Equal-time
      // edits use a stable tie-break independent of transport delivery order.
      let invalidated = false;
      if (old) {
        if (old.kind === 'delete' || kind === 'message') return true;
        if (
          kind === 'edit' &&
          old.kind === 'edit' &&
          (timestamp < Number(old.timestamp) ||
            (timestamp === old.timestamp && eventId < String(old.event_id)))
        )
          return true;
        const removed = db
          .prepare('DELETE FROM notes WHERE id IN (SELECT note FROM citations WHERE source=?)')
          .run(old.id!);
        invalidated = !!removed.changes;
        if (invalidated) this.#refreshNotes = true;
        db.prepare('DELETE FROM passages WHERE rowid=?').run(old.id!);
        db.prepare('UPDATE events SET head=0 WHERE id=?').run(old.id!);
        db.prepare(
          `UPDATE jobs SET status='cancelled' WHERE source=? AND status IN ('queued','running')`,
        ).run(old.id!);
        this.#invalidateReaders(String(old.event_id));
      }
      db.prepare('UPDATE events SET head=1 WHERE id=?').run(source);
      if (kind === 'delete') {
        if (invalidated)
          db.exec(`INSERT INTO jobs(source,kind,priority)
          SELECT id,'consolidate',2 FROM active ORDER BY timestamp DESC,message_id DESC LIMIT 1`);
        return true;
      }
      indexPassage(db, source, event.text);
      const add = (
        job: Job['kind'],
        attachment: number | null = null,
        url: string | null = null,
      ) => {
        const priority = job === 'reply' ? 0 : job === 'consolidate' ? 2 : 1;
        db.prepare('INSERT INTO jobs(source,kind,attachment,priority,url) VALUES(?,?,?,?,?)').run(
          source,
          job,
          attachment,
          priority,
          url,
        );
      };
      if (isDirectTag(event) && event.replyHandle) add('reply');
      event.attachments.forEach((_, index) => add('attachment', index));
      if (
        this.#options.pages !== false &&
        !event.fromMe &&
        (event.origin === 'live' || this.#options.fetchImportedLinks)
      ) {
        for (const url of postedUrls(event.text)) add('links', null, url);
      }
      if (this.#options.embeddings && (event.text.trim() || event.attachments.length)) add('embed');
      if (invalidated) add('consolidate');
      if (kind === 'message') {
        const row = db.prepare('UPDATE config SET messages=messages+1 RETURNING messages').get();
        if (Number(row?.messages) % 20 === 0) add('consolidate');
      }
      return true;
    });
    // Leave the flag set if projection fails so even a duplicate retry repairs it.
    if (this.#refreshNotes) {
      projectNotes(db, this.#options.dataDir);
      this.#refreshNotes = false;
    }
    return accepted;
  }

  notes(): Note[] {
    return readNotes(this.#db);
  }

  putNote(note: Note): void {
    this.putNotes([note]);
  }

  putNotes(notes: Note[]): void {
    if (!notes.length) return;
    saveNotes(this.#db, notes);
    const category = notes[0]!.category;
    const onePage = notes.every((note) => note.category === category);
    projectNotes(this.#db, this.#options.dataDir, onePage ? category : undefined);
  }

  jobs() {
    return jobSummary(this.#db, this.#options);
  }

  retryFailed(request: RetryRequest) {
    return retryFailed(this.#db, this.#options, request);
  }

  claim(lane: 'all' | 'reply' | 'background' = 'all'): Job | undefined {
    const db = this.#db;
    return transaction(db, () => {
      // Give a tag's own or quoted evidence up to 90s to settle. This does
      // not occupy the reply lane or consume an attempt. Other tags can pass.
      const now = Date.now();
      const row = db
        .prepare(
          `SELECT j.id,j.kind,j.attachment,j.url,j.attempts,j.generation,e.payload
        FROM jobs j JOIN active e ON j.source=e.id
        WHERE j.status='queued' AND j.ready<=?
          AND (?='all' OR (?='reply')=(j.kind='reply'))
          AND (j.kind!='reply' OR e.timestamp<=? OR NOT EXISTS (
            SELECT 1 FROM jobs x
            WHERE x.source IN (j.source, (SELECT id FROM active
              WHERE message_id=json_extract(e.payload,'$.quotedId')))
              AND x.kind IN ('links','attachment') AND x.status IN ('queued','running')))
          AND (j.kind!='embed' OR NOT EXISTS (
            SELECT 1 FROM jobs x WHERE x.source=j.source AND x.kind IN ('links','attachment')
              AND x.status IN ('queued','running')))
        ORDER BY j.priority,j.id LIMIT 1`,
        )
        .get(now, lane, lane, now - 90_000);
      if (!row) return;
      db.prepare("UPDATE jobs SET status='running',attempts=attempts+1 WHERE id=?").run(row.id!);
      const event: ChatEvent = JSON.parse(String(row.payload));
      return {
        id: Number(row.id),
        kind: row.kind as Job['kind'],
        event,
        attempts: Number(row.attempts) + 1,
        generation: Number(row.generation),
        ...(typeof row.url === 'string' ? { url: row.url } : {}),
        ...(row.attachment === null
          ? {}
          : { attachment: event.attachments[Number(row.attachment)] }),
      };
    });
  }

  current(job: Job): boolean {
    if (job.event.groupId !== this.#options.groupId) return false;
    return !!this.#db
      .prepare(
        `SELECT 1 FROM jobs j JOIN active e ON j.source=e.id
      WHERE j.id=? AND j.attempts=? AND j.generation=? AND j.status='running' AND e.event_id=? AND j.kind=?`,
      )
      .get(job.id, job.attempts, job.generation, job.event.eventId, job.kind);
  }

  finish(job: Job): void {
    if (this.current(job))
      this.#db.prepare("UPDATE jobs SET status='done',reason=NULL WHERE id=?").run(job.id);
  }

  fail(job: Job, reason: string, retry: boolean): void {
    if (!this.current(job)) return;
    const again = retry && job.attempts < maxAttempts;
    // Allow time for an offline service or a rate-limited background job to
    // recover. Keep the interactive model retry short while chat is online.
    const delay = job.kind === 'reply' && reason !== 'rpc_503' ? 1000 : 15_000;
    this.#db
      .prepare('UPDATE jobs SET status=?,reason=?,ready=? WHERE id=?')
      .run(
        again ? 'queued' : 'failed',
        reason.slice(0, 1024),
        again ? Date.now() + delay * 4 ** (job.attempts - 1) : 0,
        job.id,
      );
  }

  enrich(job: Job, text: string, path: string): void {
    if (!this.current(job) || (job.kind !== 'links' && job.kind !== 'attachment')) return;
    const db = this.#db;
    transaction(db, () => {
      const row = db
        .prepare('UPDATE jobs SET text=?,path=? WHERE id=? RETURNING source')
        .get(text, path, job.id);
      const source = Number(row!.source);
      indexPassage(db, source, job.event.text);
      // A manual retry can add evidence after embedding started or finished.
      // Invalidate the old vector (also used for crash recovery) and fence
      // late results. Queued embeddings already wait for all enrichments.
      db.prepare(
        'UPDATE events SET embedding=NULL,embedding_model=NULL WHERE id=? AND embedding IS NOT NULL',
      ).run(source);
      if (this.#options.embeddings)
        db.prepare(
          `UPDATE jobs SET status='queued',attempts=0,generation=generation+1,ready=0,reason=NULL
           WHERE source=? AND kind='embed' AND status IN ('running','done')`,
        ).run(source);
    });
  }

  setEmbedding(job: Job, vector: number[]): void {
    if (job.kind !== 'embed' || !this.current(job)) return;
    const unit = unitVector(vector);
    if (!unit) throw new Error('Invalid embedding');
    this.#db
      .prepare('UPDATE events SET embedding=?,embedding_model=? WHERE event_id=?')
      .run(unit, this.#options.embeddingModel ?? 'default', job.event.eventId);
  }

  search(query: string, vector?: number[], limit = 12): Passage[] {
    return find(
      this.#db,
      query,
      this.#options.embeddings ? vector : undefined,
      limit,
      this.#options.embeddingModel ?? 'default',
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

  // Anchor each periodic pass to its own ingestion batch. A backlog must
  // not make every consolidation job repeatedly read the last 20 messages.
  through(eventId: string, limit: number): Passage[] {
    return this.#db
      .prepare(
        `SELECT message_id FROM active
       WHERE id <= (SELECT id FROM events WHERE event_id=?) ORDER BY id DESC LIMIT ?`,
      )
      .all(eventId, limit)
      .map((row) => this.get(String(row.message_id))!)
      .reverse();
  }

  seen(eventId: string): boolean {
    return !!this.#db.prepare('SELECT 1 FROM events WHERE event_id=?').get(eventId);
  }

  recent(limit: number): Passage[] {
    if (!Number.isSafeInteger(limit) || limit <= 0) return [];
    return this.#db
      .prepare(`SELECT message_id FROM active ORDER BY timestamp DESC,message_id DESC LIMIT ?`)
      .all(limit)
      .map((row) => this.get(String(row.message_id))!);
  }
}

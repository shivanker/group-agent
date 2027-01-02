import type { DatabaseSync } from 'node:sqlite';
import {
  eventSchema,
  id,
  isDirectTag,
  isReplyToSelf,
  type Attachment,
  type ChatEvent,
} from '../../shared/event.ts';
import { postedUrls } from '../../shared/links.ts';
import type { AgentRequest } from '../../shared/agents.ts';
import type { ApiAnswer, ApiRequest } from '../../shared/permit.ts';
import { steadyNow } from '../clock.ts';
import {
  answerCall,
  dropCalls,
  readCall,
  readCalls,
  readWaiting,
  settleCall,
  startCall,
  type ApiCall,
} from './calls.ts';
import { fileNotes, projectNotes, saveNotes, type Note } from './notes.ts';
import { buildPages, jobSummary, retryFailed, type RetryRequest } from './operator.ts';
import { forgetClaims, indexPath, projectPages, savePage, type Page } from './pages.ts';
import {
  projectPreferences,
  readStart,
  savePreferences,
  type Defaults,
  type PreferenceChange,
} from './preferences.ts';
import { MemoryReader, type Passage } from './reader.ts';
import {
  queueDue,
  readSchedule,
  readSchedules,
  saveSchedules,
  type Schedule,
  type ScheduleChanges,
} from './schedules.ts';
import { indexPassage, unitVector } from './search.ts';
import { contextRetryMs, maxAttempts, openStore, transaction, type Options } from './store.ts';

export type { Passage, Scope } from './reader.ts';
export type { DatedNote } from './notes.ts';
export type { Claim, Page } from './pages.ts';
export type { Asker, List, Preference } from './preferences.ts';
export type { Note };
export type { ApiCall } from './calls.ts';
export type { NewSchedule, Schedule } from './schedules.ts';

/** What a finished job changes besides its own state. A job that fails or is replaced changes nothing. */
export type Changes = ScheduleChanges & { preferences?: PreferenceChange[] };

export type Job = {
  id: number;
  kind:
    'attachment' | 'links' | 'embed' | 'reply' | 'consolidate' | 'memory' | 'scheduled' | 'outcome';
  /** For a scheduled run or the outcome of an API request, the message that asked for it. */
  event: ChatEvent;
  attachment?: Attachment;
  url?: string;
  schedule?: Schedule;
  apiCall?: ApiCall;
  attempts: number;
  generation: number;
  /** When a reply was first taken. All its tries share one clock. */
  started?: number;
  /** The quick model decided that an untagged reply gets an answer. */
  wanted?: boolean;
};

/**
 * Which jobs a worker takes. What writes the notes and the pages shares a lane, so that a note
 * never changes under a pass, and a long pass holds up nothing else.
 */
export type Lane = 'all' | 'reply' | 'background' | 'memory';

/** How long a job that failed waits for its next try. */
export function retryDelay(job: Pick<Job, 'kind' | 'attempts'>, reason: string): number {
  // Allow time for an offline service or a rate-limited background job to
  // recover. Keep the interactive model retry short while chat is online.
  const delay = job.kind === 'reply' && reason !== 'rpc_503' ? 1000 : 15_000;
  return delay * 4 ** (job.attempts - 1);
}

function normalize(text: string) {
  return text.trim().replace(/\s+/gu, ' ');
}

export class Memory extends MemoryReader {
  readonly #db: DatabaseSync;
  readonly #options: Options;
  /** What the preferences start from and a reset puts back, for this instance's chat. */
  readonly start: Defaults;
  #refreshNotes = false;
  #unanswered: string[] = [];

  constructor(options: Options) {
    id.parse(options.groupId);
    const start = readStart(options.dataDir, options.groupId);
    const db = openStore(options, start);
    super(db, options.embeddings ? (options.embeddingModel ?? 'default') : undefined);
    this.#db = db;
    this.start = start;
    this.#options = { ...options };
    try {
      projectNotes(this.#db, options.dataDir);
      projectPages(this.#db, options.dataDir);
      projectPreferences(this.#db, options.dataDir);
    } catch (error) {
      this.close();
      throw error;
    }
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
      AND kind IN ('reply','consolidate','memory','scheduled','outcome')`,
      )
      .run(event.eventId, job.id, job.attempts, job.generation);
  }

  /** The same for everything behind the memory index, whose lines name no message themselves. */
  observePages(job: Job): void {
    this.#db
      .prepare(
        `INSERT OR IGNORE INTO observed(job,revision)
      SELECT j.id,e.event_id FROM jobs j,pages p,json_each(p.claims) c,
        json_each(c.value,'$.sourceIds') s JOIN active e ON e.message_id=s.value
      WHERE p.head=1 AND j.id=? AND j.status='running' AND j.attempts=? AND j.generation=?`,
      )
      .run(job.id, job.attempts, job.generation);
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
      const failed = delay === undefined && (row.kind === 'consolidate' || row.kind === 'memory');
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
    return this.overlapping(timestamp, text).length > 0;
  }

  /** Sender IDs of the live or history originals an imported message may repeat. */
  overlapping(timestamp: number, text: string): string[] {
    const rows = this.#db
      .prepare(
        `SELECT payload FROM events WHERE kind='message'
      AND timestamp BETWEEN ? AND ?`,
      )
      .iterate(timestamp - 60_000, timestamp + 60_000);
    const wanted = normalize(text);
    const senders: string[] = [];
    for (const { payload } of rows) {
      const event: ChatEvent = JSON.parse(String(payload));
      if (event.origin !== 'import' && normalize(event.text) === wanted)
        senders.push(event.senderId);
    }
    return senders;
  }

  /** Records a display name for a pseudonymous sender ID. Anything like a phone number is ignored. */
  setName(senderId: string, name: string): void {
    const clean = normalize(name).slice(0, 80);
    if (!clean || clean.replace(/\D/g, '').length >= 7) return;
    this.#db
      .prepare(
        'INSERT INTO members(sender,name) VALUES(?,?) ON CONFLICT(sender) DO UPDATE SET name=excluded.name',
      )
      .run(id.parse(senderId), clean);
  }

  ingest(input: ChatEvent): boolean {
    // A name is kept in its own table. It never becomes part of a stored message.
    const { senderName, ...event } = eventSchema.parse(input);
    if (event.groupId !== this.#options.groupId) throw new Error('Wrong group');
    const db = this.#db;
    const accepted = transaction(db, () => {
      if (senderName && event.origin === 'import') this.setName(event.senderId, senderName);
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
        .prepare(
          'SELECT id,kind,timestamp,event_id,payload FROM events WHERE message_id=? AND head=1',
        )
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
        // What else supported a lost note is read again, to see what it says by itself.
        db.prepare(
          `INSERT OR IGNORE INTO revisit SELECT o.source FROM citations c
          JOIN citations o ON o.note=c.note WHERE c.source=? AND o.source!=c.source`,
        ).run(old.id!);
        const removed = db
          .prepare('DELETE FROM notes WHERE id IN (SELECT note FROM citations WHERE source=?)')
          .run(old.id!);
        const forgotten = forgetClaims(db, messageId, Date.now());
        invalidated = !!removed.changes || forgotten;
        if (invalidated) this.#refreshNotes = true;
        db.prepare('DELETE FROM passages WHERE rowid=?').run(old.id!);
        db.prepare('UPDATE events SET head=0 WHERE id=?').run(old.id!);
        const cancelled = db
          .prepare(
            `UPDATE jobs SET status='cancelled' WHERE source=? AND status IN ('queued','running')
            RETURNING kind`,
          )
          .all(old.id!);
        if (cancelled.some((row) => row.kind === 'reply'))
          this.#unanswered.push(JSON.parse(String(old.payload)).replyHandle);
        // Notes, pages and other messages can still wait for a pass that hung on this message.
        invalidated ||= cancelled.some(
          (row) => row.kind === 'consolidate' || row.kind === 'memory',
        );
        // The agent wrote the task from the old text, so it goes with it, like a note.
        db.prepare(
          "UPDATE schedules SET status='cancelled',next=NULL WHERE source=? AND status='active'",
        ).run(old.id!);
        this.#invalidateReaders(String(old.event_id));
      }
      db.prepare('UPDATE events SET head=1 WHERE id=?').run(source);
      if (kind === 'delete') {
        if (invalidated && !this.#options.directTagsOnly)
          db.exec(`INSERT INTO jobs(source,kind,priority)
          SELECT id,'consolidate',2 FROM active ORDER BY timestamp DESC,message_id DESC LIMIT 1`);
        return true;
      }
      indexPassage(db, source, event.text);
      // An untagged reply to the agent goes to a model before anyone asked. Direct tags only
      // promises that no such message does.
      const canReply =
        !!event.replyHandle &&
        (isDirectTag(event) || (isReplyToSelf(event) && !this.#options.directTagsOnly));
      if (this.#options.directTagsOnly && !canReply) return true;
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
      if (canReply) add('reply');
      event.attachments.forEach((_, index) => add('attachment', index));
      if (this.#options.directTagsOnly) return true;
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
      projectPages(db, this.#options.dataDir);
      this.#refreshNotes = false;
    }
    return accepted;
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

  /** Writes a memory page and files the notes that it takes in. A page without claims is removed. */
  putPage(page: Page, notes: number[] = []): void {
    transaction(this.#db, () => {
      savePage(this.#db, page, Date.now());
      fileNotes(this.#db, notes);
    });
    projectPages(this.#db, this.#options.dataDir, page.path);
  }

  /** Marks notes that need no memory page. */
  fileNotes(ids: number[]): void {
    fileNotes(this.#db, ids);
  }

  /** The messages that supported a note together with one that is gone. */
  revisits(limit: number): Passage[] {
    return this.#db
      .prepare(
        'SELECT e.message_id FROM revisit r JOIN active e ON e.id=r.source ORDER BY r.source LIMIT ?',
      )
      .all(limit)
      .map((row) => this.get(String(row.message_id))!);
  }

  /** Ends the wait of messages that were read again. */
  revisited(items: Passage[]): void {
    this.#db
      .prepare(
        `DELETE FROM revisit WHERE source IN (
           SELECT id FROM events WHERE event_id IN (SELECT value FROM json_each(?)))`,
      )
      .run(JSON.stringify(items.map((item) => item.event.eventId)));
  }

  /** Queues a pass over the memory pages after this job, if one has something to do. */
  queueOrganize(job: Job): void {
    this.#db
      .prepare(
        `INSERT INTO jobs(source,kind,priority) SELECT source,'memory',2 FROM jobs WHERE id=?
         AND NOT EXISTS (SELECT 1 FROM jobs WHERE kind='memory' AND status='queued')
         AND (EXISTS (SELECT 1 FROM notes WHERE state='new')
           OR EXISTS (SELECT 1 FROM pages WHERE head=1 AND about='' AND path!='${indexPath}'))`,
      )
      .run(job.id);
  }

  jobs() {
    return jobSummary(this.#db, this.#options);
  }

  /** What is planned and not yet over, soonest first. */
  schedules(): Schedule[] {
    return readSchedules(this.#db);
  }

  /** Queues a run for every schedule that is due. Returns how many were. */
  due(now = Date.now()): number {
    return transaction(this.#db, () => queueDue(this.#db, now));
  }

  /**
   * Records an API request before it leaves. Returns nothing if this message already sent the
   * same one, so that no retry of the job and no second thought of the model repeats it.
   */
  startCall(job: Job, request: ApiRequest | AgentRequest, now = Date.now()): number | undefined {
    return transaction(this.#db, () => startCall(this.#db, job.id, request, now));
  }

  /** Keeps what came back. A receipt makes it a waiting call. */
  answerCall(id: number, answer: ApiAnswer): void {
    answerCall(this.#db, id, answer);
  }

  /** The requests that earlier attempts at this job have sent. */
  calls(job: Job): ApiCall[] {
    return readCalls(this.#db, job.id);
  }

  /** The requests whose outcome is still to come, oldest first. */
  waitingCalls(): ApiCall[] {
    return readWaiting(this.#db);
  }

  /** Stores the outcome of a waiting call and queues the message that tells the group. */
  settleCall(id: number, answer: ApiAnswer): void {
    transaction(this.#db, () => settleCall(this.#db, id, answer));
  }

  retryFailed(request: RetryRequest) {
    return retryFailed(this.#db, this.#options, request);
  }

  buildPages(commit: boolean) {
    return buildPages(this.#db, this.#options, commit);
  }

  /** The handles of questions that ended without a reply since this was last asked. */
  unanswered(): string[] {
    return this.#unanswered.splice(0);
  }

  /** Takes the next job. "time" starts the clock of a reply that has none yet. */
  claim(lane: Lane = 'all', time = steadyNow()): Job | undefined {
    const db = this.#db;
    return transaction(db, () => {
      // Give a tag's own or quoted evidence up to 90s to settle. This does
      // not occupy the reply lane or consume an attempt. Other tags can pass.
      const now = Date.now();
      const row = db
        .prepare(
          `SELECT j.id,j.kind,j.attachment,j.url,j.schedule,j.api_call,j.attempts,j.generation,
          j.started,j.wanted,e.payload
        FROM jobs j JOIN active e ON j.source=e.id
        WHERE j.status='queued' AND j.ready<=?
          AND (?='all' OR ?=CASE WHEN j.kind='reply' THEN 'reply'
            WHEN j.kind IN ('consolidate','memory') THEN 'memory' ELSE 'background' END)
          AND (j.kind!='reply' OR e.timestamp<=? OR NOT EXISTS (
            SELECT 1 FROM jobs x
            WHERE x.source IN (j.source, (SELECT id FROM active
              WHERE message_id=json_extract(e.payload,'$.quotedId')))
              AND x.kind IN ('links','attachment') AND x.status IN ('queued','running')))
          AND (j.kind!='embed' OR NOT EXISTS (
            SELECT 1 FROM jobs x WHERE x.source=j.source AND x.kind IN ('links','attachment')
              AND x.status IN ('queued','running')))
          -- The outcome follows the reply that announces the request, never the other way round.
          AND (j.kind!='outcome' OR NOT EXISTS (
            SELECT 1 FROM jobs x WHERE x.source=j.source AND x.kind='reply'
              AND x.status IN ('queued','running')))
        ORDER BY j.priority,j.id LIMIT 1`,
        )
        .get(now, lane, lane, now - 90_000);
      if (!row) return;
      const started = row.kind === 'reply' ? Number(row.started ?? Math.round(time)) : undefined;
      db.prepare("UPDATE jobs SET status='running',attempts=attempts+1,started=? WHERE id=?").run(
        started ?? null,
        row.id!,
      );
      const event: ChatEvent = JSON.parse(String(row.payload));
      return {
        id: Number(row.id),
        kind: row.kind as Job['kind'],
        event,
        attempts: Number(row.attempts) + 1,
        generation: Number(row.generation),
        ...(started === undefined ? {} : { started }),
        ...(row.wanted ? { wanted: true } : {}),
        ...(typeof row.url === 'string' ? { url: row.url } : {}),
        ...(row.schedule === null ? {} : { schedule: readSchedule(db, Number(row.schedule)) }),
        ...(row.api_call === null ? {} : { apiCall: readCall(db, Number(row.api_call)) }),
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

  /** Keeps the decision to answer an untagged reply, so that no later try asks for it again. */
  want(job: Job): void {
    this.#db.prepare('UPDATE jobs SET wanted=1 WHERE id=?').run(job.id);
  }

  /**
   * Records, before it is asked for, that this job asks for a voice call. False when it or an
   * earlier try of it already did, also across a restart.
   */
  askForCall(job: Job): boolean {
    return this.#db.prepare('UPDATE jobs SET rang=1 WHERE id=? AND rang=0').run(job.id).changes > 0;
  }

  // Schedules and preferences change only together with the job that asked for it, after its
  // message was sent.
  finish(job: Job, changes: Changes = {}): void {
    const db = this.#db;
    transaction(db, () => {
      if (!this.current(job)) return;
      db.prepare("UPDATE jobs SET status='done',reason=NULL WHERE id=?").run(job.id);
      saveSchedules(db, job, changes);
      savePreferences(db, job, changes.preferences ?? [], Date.now(), this.start);
      dropCalls(db, job);
    });
    if (changes.preferences?.length) projectPreferences(db, this.#options.dataDir);
  }

  fail(job: Job, reason: string, retry: boolean): void {
    if (!this.current(job)) return;
    // A message that answers no tag waits out a longer outage, about 85 minutes, rather than get lost.
    const posted = job.kind === 'scheduled' || job.kind === 'outcome';
    const again = retry && job.attempts < (posted ? 6 : maxAttempts);
    if (!again && job.kind === 'reply') this.#unanswered.push(job.event.replyHandle!);
    this.#db
      .prepare('UPDATE jobs SET status=?,reason=?,ready=? WHERE id=?')
      .run(
        again ? 'queued' : 'failed',
        reason.slice(0, 1024),
        again ? Date.now() + retryDelay(job, reason) : 0,
        job.id,
      );
  }

  /**
   * Puts a job back for later. What it ran into says nothing about it, so no attempt is used up,
   * and the clock of a reply starts again.
   */
  postpone(job: Job, reason: string, ms: number): void {
    if (!this.current(job)) return;
    this.#db
      .prepare(
        "UPDATE jobs SET status='queued',attempts=attempts-1,started=NULL,reason=?,ready=? WHERE id=?",
      )
      .run(reason, Date.now() + ms, job.id);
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
}

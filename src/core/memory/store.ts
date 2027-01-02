import { chmodSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { adoptInstructions, seedPreferences, type Defaults } from './preferences.ts';

export function transaction<T>(db: DatabaseSync, operation: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

export const maxAttempts = 3;
export const contextRetryMs = [1000, 4000] as const;

export type Options = {
  dataDir: string;
  groupId: string;
  directTagsOnly?: boolean;
  embeddings: boolean;
  embeddingModel?: string;
  fetchImportedLinks: boolean;
  pages?: boolean;
  transcription?: boolean;
  /** Members can have the agent post later. Off keeps what is planned but runs nothing. */
  schedules?: boolean;
};

export function openStore(
  {
    dataDir,
    groupId,
    directTagsOnly,
    embeddings,
    fetchImportedLinks,
    pages = true,
    schedules,
  }: Options,
  start?: Defaults,
): DatabaseSync {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = join(dataDir, 'memory.sqlite');
  // Never open/close an existing SQLite file outside SQLite. Closing even
  // a second descriptor can drop the process's POSIX locks on that file.
  const existing = lstatSync(file, { throwIfNoEntry: false });
  if (!existing) writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
  else {
    if (!existing.isFile()) throw new Error('Invalid memory file');
    chmodSync(file, 0o600);
  }

  const db = new DatabaseSync(file);
  try {
    // Only the owner of the lifetime lock may recover interrupted work.
    db.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA temp_store=MEMORY;');
    transaction(db, () => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS config (
          singleton INTEGER PRIMARY KEY CHECK(singleton=1),
          group_id TEXT NOT NULL,
          messages INTEGER NOT NULL DEFAULT 0
        ) STRICT;
      `);
      db.prepare('INSERT OR IGNORE INTO config(singleton, group_id) VALUES (1, ?)').run(groupId);
      if (db.prepare('SELECT group_id FROM config').get()?.group_id !== groupId) {
        throw new Error('Memory belongs to a different group');
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS events (
          id INTEGER PRIMARY KEY,
          event_id TEXT NOT NULL UNIQUE,
          message_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          timestamp INTEGER NOT NULL,
          payload TEXT NOT NULL,
          head INTEGER NOT NULL DEFAULT 0,
          embedding_model TEXT,
          embedding BLOB
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS head ON events(message_id) WHERE head=1;
        CREATE UNIQUE INDEX IF NOT EXISTS original ON events(message_id) WHERE kind='message';
        CREATE INDEX IF NOT EXISTS timeline ON events(timestamp,message_id) WHERE head=1 AND kind!='delete';
        CREATE INDEX IF NOT EXISTS history ON events(timestamp) WHERE kind='message';
        CREATE VIEW IF NOT EXISTS active AS SELECT * FROM events WHERE head=1 AND kind!='delete';

        CREATE VIRTUAL TABLE IF NOT EXISTS passages USING fts5(body, derived);

        -- Display names an operator chose to import, by the same pseudonymous
        -- sender ID that events carry. Never a phone number or address.
        CREATE TABLE IF NOT EXISTS members (
          sender TEXT PRIMARY KEY,
          name TEXT NOT NULL
        ) STRICT;

        CREATE TABLE IF NOT EXISTS notes (
          id INTEGER PRIMARY KEY,
          category TEXT NOT NULL,
          title TEXT NOT NULL,
          text TEXT NOT NULL,
          status TEXT NOT NULL,
          sources TEXT NOT NULL,
          -- 'new' until a memory page took it in, then 'filed'. 'old' ones are from before there
          -- were pages and wait for the operator to have them filed.
          state TEXT NOT NULL,
          UNIQUE(category,title,text,sources)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS citations (
          note INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
          source INTEGER NOT NULL REFERENCES events(id),
          PRIMARY KEY(source,note)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS note_citations ON citations(note);

        -- What the agent knows, by topic, written from the notes. Each write adds a version, and
        -- only the one at the head is ever shown. "claims" lists each fact with its message IDs.
        CREATE TABLE IF NOT EXISTS pages (
          id INTEGER PRIMARY KEY,
          path TEXT NOT NULL,
          about TEXT NOT NULL,
          claims TEXT NOT NULL,
          time INTEGER NOT NULL,
          head INTEGER NOT NULL DEFAULT 1
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS current_pages ON pages(path) WHERE head=1;
        -- Messages that supported a note together with one that is gone. They are read again.
        CREATE TABLE IF NOT EXISTS revisit (
          source INTEGER PRIMARY KEY REFERENCES events(id)
        ) STRICT;

        CREATE TABLE IF NOT EXISTS jobs (
          id INTEGER PRIMARY KEY,
          source INTEGER NOT NULL REFERENCES events(id),
          kind TEXT NOT NULL,
          attachment INTEGER,
          url TEXT,
          priority INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'queued',
          attempts INTEGER NOT NULL DEFAULT 0,
          generation INTEGER NOT NULL DEFAULT 0,
          ready INTEGER NOT NULL DEFAULT 0,
          reason TEXT,
          text TEXT,
          path TEXT
        ) STRICT;
        CREATE INDEX IF NOT EXISTS source_jobs ON jobs(source);

        -- What a member asked the agent to post later. Each run is a job of kind 'scheduled'.
        CREATE TABLE IF NOT EXISTS schedules (
          id INTEGER PRIMARY KEY,
          source INTEGER NOT NULL REFERENCES events(id),
          task TEXT NOT NULL,
          cron TEXT,
          zone TEXT NOT NULL,
          next INTEGER,
          until INTEGER,
          memo TEXT,
          runs INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'active'
        ) STRICT;

        -- API requests handed to tool-permit for a member's message. A row is written before
        -- its request leaves and goes once its outcome has been told. A number is never given
        -- twice, so a job that names a call that is gone cannot mean a newer one.
        CREATE TABLE IF NOT EXISTS api_calls (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          source INTEGER NOT NULL REFERENCES events(id),
          request TEXT NOT NULL,
          time INTEGER NOT NULL,
          call TEXT,
          status TEXT NOT NULL DEFAULT 'sent',
          text TEXT NOT NULL DEFAULT ''
        ) STRICT;
        -- How members want the agent to talk. "list" is 'persona' or the platform that an entry is
        -- for. An entry that ended is history. "source" and "ended_by" only record which message
        -- asked, none for a default. Editing or deleting that message changes nothing here.
        CREATE TABLE IF NOT EXISTS preferences (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          list TEXT NOT NULL,
          text TEXT NOT NULL,
          source INTEGER REFERENCES events(id),
          started INTEGER NOT NULL,
          ended INTEGER,
          ended_by INTEGER REFERENCES events(id),
          replaced_by INTEGER REFERENCES preferences(id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS due ON schedules(next) WHERE status='active';
        CREATE INDEX IF NOT EXISTS queue ON jobs(priority,id) WHERE status='queued';
        CREATE INDEX IF NOT EXISTS running ON jobs(kind) WHERE status='running';

        -- Evidence is specific to one in-flight model context. On restart
        -- the entire context is rebuilt, so these rows need no durability.
        CREATE TEMP TABLE observed (
          job INTEGER NOT NULL,
          revision TEXT NOT NULL,
          PRIMARY KEY(job,revision)
        ) STRICT;
        CREATE TEMP TRIGGER forget_observed AFTER UPDATE OF status ON main.jobs
        WHEN OLD.status='running' AND NEW.status!='running'
        BEGIN
          DELETE FROM observed WHERE job=OLD.id;
        END;

        -- A crash may happen between persisting a complete result and finish().
        UPDATE jobs SET status='done',reason=NULL WHERE status='running' AND
          (text IS NOT NULL OR (kind='embed' AND EXISTS (
            SELECT 1 FROM events WHERE id=jobs.source AND embedding IS NOT NULL
          )));
        UPDATE jobs SET status=CASE WHEN attempts >= ${maxAttempts} THEN 'failed' ELSE 'queued' END,
          reason='Interrupted' WHERE status='running';
      `);
      const columns = db.prepare('PRAGMA table_info(jobs)').all();
      if (!columns.some((row) => row.name === 'generation'))
        db.exec('ALTER TABLE jobs ADD COLUMN generation INTEGER NOT NULL DEFAULT 0');
      if (!columns.some((row) => row.name === 'schedule'))
        db.exec('ALTER TABLE jobs ADD COLUMN schedule INTEGER REFERENCES schedules(id)');
      if (!columns.some((row) => row.name === 'api_call'))
        db.exec('ALTER TABLE jobs ADD COLUMN api_call INTEGER');
      // When the clock of an answer started, and whether an untagged reply is to get one.
      if (!columns.some((row) => row.name === 'started'))
        db.exec(`ALTER TABLE jobs ADD COLUMN started INTEGER;
          ALTER TABLE jobs ADD COLUMN wanted INTEGER NOT NULL DEFAULT 0`);
      // Whether the job asked for a voice call, so that no later try of it asks again.
      if (!columns.some((row) => row.name === 'rang'))
        db.exec('ALTER TABLE jobs ADD COLUMN rang INTEGER NOT NULL DEFAULT 0');
      if (
        !db
          .prepare('PRAGMA table_info(notes)')
          .all()
          .some((row) => row.name === 'state')
      )
        db.exec("ALTER TABLE notes ADD COLUMN state TEXT NOT NULL DEFAULT 'old'");
      seedPreferences(db, Date.now(), start);
      adoptInstructions(db);
      // A switch to direct tags must not resume earlier background work.
      if (directTagsOnly)
        db.exec(`UPDATE jobs SET status='cancelled',reason='Direct tags only'
          WHERE status='queued' AND kind!='reply' AND NOT (
            kind='attachment' AND EXISTS (
              SELECT 1 FROM jobs r WHERE r.source=jobs.source AND r.kind='reply' AND r.status='queued'
            )
          )`);
      if (!schedules)
        db.exec(`UPDATE jobs SET status='cancelled',reason='Schedules disabled'
        WHERE status='queued' AND kind='scheduled'`);
      if (!embeddings)
        db.exec(`UPDATE jobs SET status='cancelled',reason='Embeddings disabled'
        WHERE status='queued' AND kind='embed'`);
      if (!pages)
        db.exec(`UPDATE jobs SET status='cancelled',reason='Page reading disabled'
        WHERE status='queued' AND kind='links'`);
      if (!fetchImportedLinks)
        db.exec(`UPDATE jobs SET status='cancelled',reason='Historical links disabled'
        WHERE status='queued' AND kind='links' AND EXISTS (
          SELECT 1 FROM events WHERE id=jobs.source AND json_extract(payload,'$.origin')!='live'
        )`);
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

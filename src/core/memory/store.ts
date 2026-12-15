import { closeSync, constants, fchmodSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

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

export function openStore(dataDir: string, groupId: string): DatabaseSync {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = join(dataDir, 'memory.sqlite');
  const fd = openSync(file, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    fchmodSync(fd, 0o600);
  } finally {
    closeSync(fd);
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
          embedding BLOB
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS head ON events(message_id) WHERE head=1;
        CREATE UNIQUE INDEX IF NOT EXISTS original ON events(message_id) WHERE kind='message';
        CREATE INDEX IF NOT EXISTS timeline ON events(timestamp,message_id) WHERE head=1 AND kind!='delete';
        CREATE INDEX IF NOT EXISTS history ON events(timestamp) WHERE kind='message';
        CREATE VIEW IF NOT EXISTS active AS SELECT * FROM events WHERE head=1 AND kind!='delete';

        CREATE VIRTUAL TABLE IF NOT EXISTS passages USING fts5(body, derived);

        CREATE TABLE IF NOT EXISTS notes (
          id INTEGER PRIMARY KEY,
          category TEXT NOT NULL,
          title TEXT NOT NULL,
          text TEXT NOT NULL,
          status TEXT NOT NULL,
          sources TEXT NOT NULL,
          UNIQUE(category,title,text,sources)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS citations (
          note INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
          source INTEGER NOT NULL REFERENCES events(id),
          PRIMARY KEY(source,note)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS note_citations ON citations(note);

        CREATE TABLE IF NOT EXISTS jobs (
          id INTEGER PRIMARY KEY,
          source INTEGER NOT NULL REFERENCES events(id),
          kind TEXT NOT NULL,
          attachment INTEGER,
          priority INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'queued',
          attempts INTEGER NOT NULL DEFAULT 0,
          ready INTEGER NOT NULL DEFAULT 0,
          reason TEXT,
          text TEXT,
          path TEXT
        ) STRICT;
        CREATE INDEX IF NOT EXISTS source_jobs ON jobs(source);
        CREATE INDEX IF NOT EXISTS queue ON jobs(priority,id) WHERE status='queued';
        UPDATE jobs SET status=CASE WHEN attempts >= ${maxAttempts} THEN 'failed' ELSE 'queued' END,
          reason='Interrupted' WHERE status='running';
      `);
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

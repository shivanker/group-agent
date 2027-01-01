import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { Post } from '../shared/provenance.ts';
import { Denied } from './audit.ts';

function hash(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

// Only digests go on disk. The ledger is private to the gate, separate from
// the read-only audit volume. The original URL including query must match.
export class Sources {
  readonly #db: DatabaseSync;
  readonly #groupId: string;
  constructor(path: string, groupId: string) {
    this.#groupId = groupId;
    const db = (this.#db = new DatabaseSync(path));
    // Acquire the gate's writer lock before opening the shared audit log.
    // A second gate must not mark a running instance's connections interrupted.
    try {
      db.exec(`
    PRAGMA locking_mode=EXCLUSIVE;
    CREATE TABLE IF NOT EXISTS identity (id INTEGER PRIMARY KEY CHECK(id=1),groupKey TEXT) STRICT;
    CREATE TABLE IF NOT EXISTS revisions (source TEXT PRIMARY KEY,kind TEXT,event TEXT,time INTEGER) STRICT;
    CREATE TABLE IF NOT EXISTS grants (source TEXT,url TEXT,historical INTEGER NOT NULL,PRIMARY KEY(source,url)) STRICT;
    CREATE INDEX IF NOT EXISTS by_url ON grants(url);
    CREATE TABLE IF NOT EXISTS searches(time INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS issue_changes(time INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS spending(time INTEGER NOT NULL,usd REAL NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS filed(trace TEXT,repo TEXT,number INTEGER NOT NULL,time INTEGER NOT NULL,PRIMARY KEY(trace,repo)) STRICT;
   `);
      // Older ledgers did not distinguish imports from live posts. Deny reads
      // of ambiguous member grants when historical fetching is off.
      if (
        !db
          .prepare('PRAGMA table_info(grants)')
          .all()
          .some((row) => row.name === 'historical')
      ) {
        db.exec(`ALTER TABLE grants ADD COLUMN historical INTEGER NOT NULL DEFAULT 1;
        UPDATE grants SET historical=0 WHERE source LIKE 'search %';`);
      }
      db.prepare('INSERT OR IGNORE INTO identity VALUES (1,?)').run(hash(groupId));
      if (db.prepare('SELECT groupKey FROM identity').get()?.groupKey !== hash(groupId)) {
        throw new Error('Gate belongs to another group');
      }
    } catch (error) {
      db.close();
      throw error;
    }
  }
  post(post: Post) {
    if (post.groupId !== this.#groupId) throw new Denied('not authorized');
    const db = this.#db;
    const source = 'member ' + hash(post.messageId);
    const revision = post.kind === 'edit' ? post.eventId : hash(post.eventId);
    const old = db.prepare('SELECT * FROM revisions WHERE source=?').get(source);
    // The gate may have acknowledged an event before the core went offline.
    // On retry the adapter can downgrade it to history. Only tighten access
    // to the current revision, never replace its URL set or promote it back.
    // Older ledgers identify originals by message ID and timestamp alone.
    if (
      post.origin !== 'live' &&
      post.kind !== 'delete' &&
      old?.kind === post.kind &&
      old.time === post.timestamp &&
      (old.event === revision || (post.kind === 'message' && old.event === ''))
    ) {
      db.prepare('UPDATE grants SET historical=1 WHERE source=? AND historical=0').run(source);
      return;
    }
    // Keep head selection in step with the revision store, including deletes
    // arriving ahead of originals. Only edit IDs are needed to break ties.
    if (
      old &&
      (old.kind === 'delete' ||
        post.kind === 'message' ||
        (post.kind === 'edit' &&
          old.kind === 'edit' &&
          (post.timestamp < Number(old.time) ||
            (post.timestamp === old.time && post.eventId <= String(old.event)))))
    )
      return;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('INSERT OR REPLACE INTO revisions VALUES(?,?,?,?)').run(
        source,
        post.kind,
        revision,
        post.timestamp,
      );
      db.prepare('DELETE FROM grants WHERE source=?').run(source);
      if (post.kind !== 'delete')
        for (const url of post.urls) this.#grant(source, url, post.origin !== 'live');
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  #grant(source: string, url: string, historical: boolean) {
    this.#db
      .prepare('INSERT OR IGNORE INTO grants VALUES(?,?,?)')
      .run(source, hash(url), Number(historical));
  }
  searched(trace: string, url: string) {
    this.#grant('search ' + trace, url, false);
  }
  github(trace: string, url: string) {
    this.#grant('github ' + trace, url, false);
  }
  find(url: string, includeHistory = false): string | undefined {
    const row = this.#db
      .prepare(
        'SELECT source,historical FROM grants WHERE url=? AND historical<=? ORDER BY historical LIMIT 1',
      )
      .get(hash(url), Number(includeHistory));
    if (!row) return;
    const source = String(row.source).slice(0, 39);
    return row.historical ? source.replace(/^member /, 'history ') : source;
  }
  takeSearch(now = Date.now()) {
    this.#db.prepare('DELETE FROM searches WHERE time<=?').run(now - 60_000);
    if (Number(this.#db.prepare('SELECT count(*) AS n FROM searches').get()?.n) >= 5)
      throw new Denied('rate limited');
    this.#db.prepare('INSERT INTO searches VALUES(?)').run(now);
  }
  // What the smart model cost in the last 24 hours, in US dollars.
  spent(now = Date.now()) {
    this.#db.prepare('DELETE FROM spending WHERE time<=?').run(now - 86_400_000);
    return Number(this.#db.prepare('SELECT total(usd) AS usd FROM spending').get()?.usd);
  }
  spend(usd: number, now = Date.now()) {
    this.#db.prepare('INSERT INTO spending VALUES(?,?)').run(now, usd);
  }
  // Thirty issues filed or edited an hour, whoever asks.
  takeIssueChange(now = Date.now()) {
    this.#db.prepare('DELETE FROM issue_changes WHERE time<=?').run(now - 3600_000);
    if (Number(this.#db.prepare('SELECT count(*) AS n FROM issue_changes').get()?.n) >= 30)
      throw new Denied('rate limited');
    this.#db.prepare('INSERT INTO issue_changes VALUES(?)').run(now);
  }
  // A request files one issue in a repository. A job that runs again after a
  // failure has the same trace, so it finds that issue and does not file another.
  filed(trace: string, repo: string): number | undefined {
    const row = this.#db
      .prepare('SELECT number FROM filed WHERE trace=? AND repo=?')
      .get(trace, repo.toLowerCase());
    return row && Number(row.number);
  }
  file(trace: string, repo: string, number: number, now = Date.now()) {
    this.#db.prepare('DELETE FROM filed WHERE time<=?').run(now - 30 * 86_400_000);
    this.#db
      .prepare('INSERT OR REPLACE INTO filed VALUES(?,?,?,?)')
      .run(trace, repo.toLowerCase(), number, now);
  }
  close() {
    this.#db.close();
  }
}

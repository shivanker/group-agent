import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { InvalidCapability, Throttled } from '../shared/adapter.ts';
import { chatId, eventSchema, isDirectChat, type ChatEvent } from '../shared/event.ts';

export type Incoming<Media> = {
  event: ChatEvent;
  media?: Media;
  participant?: string;
  alternate?: string;
  targetAuthor?: string;
};

// Device numbers do not identify different users. Never compare the digits
// alone, because PN and LID are distinct namespaces.
export function user(jid?: string | null): string | undefined {
  const match = jid?.match(
    /^(\d+)(?:_\d+)?(?::\d+)?@(s\.whatsapp\.net|c\.us|hosted|hosted\.lid|lid)$/,
  );
  if (!match) return;
  return match[1] + (match[2]!.endsWith('lid') ? '@lid' : '@s.whatsapp.net');
}

export function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

function secure(path: string, directory: boolean) {
  // Closing a second file descriptor outside SQLite would release all POSIX
  // locks held by this process on the same database inode.
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat && !directory) {
    writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
    return;
  }
  if (
    !stat ||
    stat.uid !== process.getuid?.() ||
    (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)
  )
    throw new Error('Unsafe WhatsApp storage');
  chmodSync(path, directory ? 0o700 : 0o600);
}

export function openState(
  dataDir: string,
  groupId: string,
  subdir: 'whatsapp' | 'gowa',
): DatabaseSync {
  if (subdir !== 'whatsapp' && subdir !== 'gowa') throw new Error('Invalid WhatsApp storage');
  if (subdir === 'whatsapp' && isDirectChat(groupId))
    throw new Error('The Baileys transport serves groups only. Use GOWA for a direct chat.');
  if (!chatId.safeParse(groupId).success) throw new Error('Invalid WhatsApp chat');
  const dir = join(dataDir, subdir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  secure(dir, true);
  const file = join(dir, 'state.sqlite');
  secure(file, false);
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      PRAGMA locking_mode=EXCLUSIVE;
      PRAGMA temp_store=MEMORY;
      PRAGMA secure_delete=ON;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS account (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), group_id TEXT NOT NULL, creds TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS keys (
        type TEXT NOT NULL, name TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(type,name)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS current (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, timestamp INTEGER NOT NULL, event TEXT NOT NULL,
        participant TEXT, reply TEXT UNIQUE, media TEXT UNIQUE, reference TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS participants (
        sender TEXT PRIMARY KEY, pn TEXT UNIQUE, lid TEXT UNIQUE
      ) STRICT;
      CREATE TABLE IF NOT EXISTS outbox (
        seq INTEGER PRIMARY KEY, event TEXT UNIQUE NOT NULL, payload TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS sent (id TEXT PRIMARY KEY) STRICT;
      CREATE TABLE IF NOT EXISTS posts (
        trace TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, scheduled INTEGER NOT NULL DEFAULT 1
      ) STRICT;
      CREATE TABLE IF NOT EXISTS reactions (
        id TEXT PRIMARY KEY, handle TEXT NOT NULL, wanted INTEGER NOT NULL DEFAULT 1,
        shown INTEGER NOT NULL DEFAULT 0, tries INTEGER NOT NULL DEFAULT 0
      ) STRICT;
    `);
    // Before this column, every post counted toward the hourly limit.
    const columns = db.prepare('PRAGMA table_info(posts)').all();
    if (!columns.some((column) => column.name === 'scheduled'))
      db.exec('ALTER TABLE posts ADD COLUMN scheduled INTEGER NOT NULL DEFAULT 1');
    db.prepare('INSERT OR IGNORE INTO account(singleton,group_id) VALUES(1,?)').run(groupId);
    if (db.prepare('SELECT group_id FROM account').get()?.group_id !== groupId)
      throw new Error('WhatsApp state belongs to a different group');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export const digest = (handle: string) => createHash('sha256').update(handle).digest('hex');

export const replyWindowMs = 10 * 60_000;
export const postsPerHour = 30;

export function messages<Media>(db: DatabaseSync, groupId: string) {
  if (!db.prepare('SELECT 1 FROM account WHERE group_id=?').get(groupId))
    throw new Error('Invalid WhatsApp group scope');
  const lookup = db.prepare('SELECT * FROM participants WHERE pn=? OR lid=? ORDER BY rowid');
  const find = (jid: string) => lookup.get(jid, jid);
  const canonical = (jid: string) => String(find(jid)?.sender ?? jid);
  function identity(primary: string, alternate?: string) {
    const isLid = primary.endsWith('@lid');
    if (alternate && isLid === alternate.endsWith('@lid')) return;
    const pn = isLid ? alternate : primary;
    const lid = isLid ? primary : alternate;
    // Two rows are compatible only when each knew just one side of the
    // pair. Preserve the first accepted sender regardless of stanza order.
    const rows = lookup.all(pn ?? null, lid ?? null);
    for (const row of rows) {
      if ((pn && row.pn && row.pn !== pn) || (lid && row.lid && row.lid !== lid)) return;
    }
    return { sender: String(rows[0]?.sender ?? lid ?? primary), pn, lid, merge: rows[1]?.sender };
  }

  const queue = {
    alternate(jid: string) {
      const row = find(jid);
      const other = jid.endsWith('@lid') ? row?.pn : row?.lid;
      return other ? String(other) : null;
    },
    accept({ event, media, participant, alternate, targetAuthor }: Incoming<Media>) {
      if (event.groupId !== groupId) throw new Error('Invalid WhatsApp event scope');
      return transaction(db, () => {
        // Only accepted group originals can bind a pair of stanza addresses.
        // Never learn from a quoted key, protocol payload or claimed editor.
        const actor = identity(event.senderId, alternate);
        if (!actor) return false;
        const current = db
          .prepare('SELECT participant FROM current WHERE id=?')
          .get(event.messageId);
        const original = current?.participant && user(String(current.participant));
        const author = original && canonical(original);
        if (event.kind === 'edit') {
          // A missing original (including legacy rows with no author) is no proof.
          if (!author || canonical(event.senderId) !== author) return false;
        }
        // An admin revoke names the original participant, not the admin.
        // messages.delete is an independent account action with no such field.
        if (targetAuthor && author && canonical(targetAuthor) !== author) {
          // A revoke may be the first stanza carrying both addresses. Use
          // that pair only for this deletion, never as authority for edits.
          const samePair =
            (targetAuthor === event.senderId && original === alternate) ||
            (targetAuthor === alternate && original === event.senderId);
          if (event.kind !== 'delete' || !samePair) return false;
        }

        // Match core ordering even if a revoke beats the original. Losing
        // revisions can never re-arm spent capabilities or revive stale media.
        const result = db
          .prepare(
            `
          INSERT INTO current(id,kind,timestamp,event,participant,reply,media,reference)
          VALUES(?,?,?,?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,timestamp=excluded.timestamp,event=excluded.event,
            reply=excluded.reply,media=excluded.media,reference=excluded.reference
          WHERE current.kind!='delete' AND (excluded.kind='delete' OR
            (excluded.kind='edit' AND (current.kind='message' OR
              (excluded.timestamp,excluded.event)>(current.timestamp,current.event))))
            AND current.event!=excluded.event
        `,
          )
          .run(
            event.messageId,
            event.kind,
            event.timestamp,
            event.eventId,
            participant ?? null,
            event.replyHandle ? digest(event.replyHandle) : null,
            media ? digest(event.attachments[0]!.handle) : null,
            media ? JSON.stringify(media) : null,
          );
        if (!result.changes) return false;
        if (event.kind === 'message') {
          if (actor.merge) db.prepare('DELETE FROM participants WHERE sender=?').run(actor.merge);
          db.prepare(
            `
            INSERT INTO participants(sender,pn,lid) VALUES(?,?,?)
            ON CONFLICT(sender) DO UPDATE SET pn=coalesce(pn,excluded.pn),lid=coalesce(lid,excluded.lid)
          `,
          ).run(actor.sender, actor.pn ?? null, actor.lid ?? null);
        }
        db.prepare('INSERT INTO outbox(event,payload) VALUES(?,?)').run(
          event.eventId,
          JSON.stringify({
            ...event,
            senderId: canonical(event.senderId),
            mentions: event.mentions.map(canonical),
          }),
        );
        return true;
      });
    },
    next(): ChatEvent | undefined {
      const row = db.prepare('SELECT payload FROM outbox ORDER BY seq LIMIT 1').get();
      if (!row) return;
      const event = eventSchema.parse(JSON.parse(String(row.payload)));
      if (event.groupId !== groupId) throw new Error('Invalid outbox scope');
      return event;
    },
    ack(eventId: string) {
      db.prepare('DELETE FROM outbox WHERE event=?').run(eventId);
    },
    activeIds() {
      return db
        .prepare("SELECT id FROM current WHERE kind!='delete'")
        .all()
        .map((r) => String(r.id));
    },
    checkReply(handle: string, now: number) {
      const row = db
        .prepare(
          "SELECT 1 FROM current WHERE reply=? AND kind='message' AND timestamp BETWEEN ? AND ?",
        )
        .get(digest(handle), now - replyWindowMs, now + 60_000);
      if (!row) throw new InvalidCapability('Invalid or consumed reply handle');
    },
    /** The message that an unspent reply handle answers. */
    replyTo(handle: string) {
      const row = db.prepare('SELECT id FROM current WHERE reply=?').get(digest(handle));
      return row ? String(row.id) : undefined;
    },
    /**
     * Whether this chat has the message and it is still there. One that this adapter sent, or
     * that one of the given senders (the account itself) wrote, does not count.
     */
    has(messageId: string, exclude: string[] = []) {
      const row = db
        .prepare(
          "SELECT participant FROM current WHERE id=? AND kind!='delete' AND id NOT IN (SELECT id FROM sent)",
        )
        .get(messageId);
      return !!row && !exclude.includes(String(row.participant));
    },
    consume(handle: string, now = Date.now()) {
      // A committed claim precedes any send, including the first network await.
      const row = db
        .prepare(
          "UPDATE current SET reply=NULL WHERE reply=? AND kind='message' AND timestamp BETWEEN ? AND ? RETURNING id,participant",
        )
        .get(digest(handle), now - replyWindowMs, now + 60_000);
      if (!row) throw new InvalidCapability('Invalid or consumed reply handle');
      return { id: String(row.id), participant: String(row.participant) };
    },
    /**
     * Whether nothing that is still in the chat is as new as this message, by WhatsApp's times.
     * An edited message counts from the time of its edit, so it may count as newer.
     */
    latest(messageId: string) {
      const own = db.prepare('SELECT timestamp FROM current WHERE id=?').get(messageId);
      if (typeof own?.timestamp !== 'number') return false;
      return !db
        .prepare("SELECT 1 FROM current WHERE id!=? AND kind!='delete' AND timestamp>=?")
        .get(messageId, own.timestamp);
    },
    media(handle: string): Media {
      const row = db.prepare('SELECT reference FROM current WHERE media=?').get(digest(handle));
      if (!row) throw new InvalidCapability('Invalid media handle');
      return JSON.parse(String(row.reference));
    },
    // Neither transport echoes back what this adapter sends. Queue a sent reply or planned
    // message as an ordinary message from the account, so the core keeps its text and a later
    // quote of it is recognized.
    recordSent(reply: {
      id: string;
      sender: string;
      text: string;
      quotedId?: string;
      timestamp: number;
    }) {
      const { id: messageId, sender, text, quotedId, timestamp } = reply;
      const event = eventSchema.safeParse({
        // The same ID a normalized frame for this message would get, so an echo is a duplicate.
        eventId: createHash('sha256')
          .update(JSON.stringify([groupId, messageId, 'message']))
          .digest('hex'),
        groupId,
        messageId,
        senderId: sender,
        timestamp,
        kind: 'message',
        origin: 'live',
        fromMe: true,
        forwarded: false,
        text,
        mentions: [],
        mentionsSelf: false,
        quotedId,
        attachments: [],
      });
      if (!event.success) return false;
      db.prepare('INSERT OR IGNORE INTO sent(id) VALUES(?)').run(messageId);
      return queue.accept({ event: event.data, participant: sender });
    },
    /** Whether this adapter sent the message itself. */
    sent(messageId: string) {
      return !!db.prepare('SELECT 1 FROM sent WHERE id=?').get(messageId);
    },
    // A posted message answers no tag, so no reply handle bounds it. Commit its trace before
    // any send so that it is accepted once, and limit how many scheduled ones the group gets in
    // an hour. The outcome of an API request is not one: a member is waiting for it.
    // Returns the message to quote, if this adapter knows it. A deleted one refuses the post.
    claimPost(trace: string, quotedId?: string, scheduled = false, now = Date.now()) {
      return transaction(db, () => {
        db.prepare('DELETE FROM posts WHERE timestamp<?').run(now - 30 * 24 * 3600_000);
        if (
          !db
            .prepare('INSERT OR IGNORE INTO posts(trace,timestamp,scheduled) VALUES(?,?,?)')
            .run(trace, now, Number(scheduled)).changes
        )
          throw new InvalidCapability('Message already posted');
        const recent = db
          .prepare('SELECT count(*) AS n FROM posts WHERE scheduled AND timestamp>?')
          .get(now - 3600_000);
        if (scheduled && Number(recent?.n) > postsPerHour)
          throw new Throttled('Too many planned messages');
        const row = db
          .prepare('SELECT id,kind,participant FROM current WHERE id=?')
          .get(quotedId ?? null);
        // The core cancels the task when it hears of the deletion. This covers the time before.
        if (row?.kind === 'delete') throw new InvalidCapability('Request deleted');
        return row?.participant
          ? { id: String(row.id), participant: String(row.participant) }
          : undefined;
      });
    },
  };
  return queue;
}

// Only normalized events are retried. A core ack can get lost, so the event
// including its original handles stays in SQLite until deliver resolves.
export function forward(
  queue: Pick<ReturnType<typeof messages>, 'next' | 'ack'>,
  deliver: (event: ChatEvent) => Promise<void>,
) {
  let stopped = false;
  let running = false;
  let timer: NodeJS.Timeout | undefined;
  let delay = 1000;

  async function drain() {
    running = true;
    try {
      while (!stopped) {
        const event = queue.next();
        if (!event) break;
        const id = event.eventId;
        await deliver(event);
        if (stopped) break;
        queue.ack(id);
        delay = 1000;
      }
    } catch {
      if (!stopped) {
        timer = setTimeout(() => {
          timer = undefined;
          wake();
        }, delay);
        delay = Math.min(delay * 2, 60000);
      }
    } finally {
      running = false;
    }
  }
  function wake() {
    if (!running && !timer && !stopped) void drain();
  }
  return {
    wake,
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

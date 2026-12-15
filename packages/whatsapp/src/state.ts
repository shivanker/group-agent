import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  BufferJSON,
  initAuthCreds,
  type AuthenticationState,
  type SignalDataType,
  type SignalDataTypeMap,
  type SignalKeyStore,
} from 'baileys';
import { InvalidCapability } from '../../../src/shared/adapter.ts';
import { eventSchema, type ChatEvent } from '../../../src/shared/event.ts';
import { user, type Incoming, type MediaRef } from './normalize.ts';

function transaction<T>(db: DatabaseSync, work: () => T): T {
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

export function openState(dataDir: string, groupId: string) {
  if (!/^\d+(?:-\d+)?@g\.us$/.test(groupId) || groupId.length > 256)
    throw new Error('Invalid WhatsApp group');
  const dir = join(dataDir, 'whatsapp');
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
    `);
    db.prepare('INSERT OR IGNORE INTO account(singleton,group_id) VALUES(1,?)').run(groupId);
    if (db.prepare('SELECT group_id FROM account').get()?.group_id !== groupId)
      throw new Error('WhatsApp state belongs to a different group');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// Baileys can receive account-wide sync/control frames even with shouldIgnoreJid.
// Keep Signal material and the selected group's sender keys and message secrets.
// In particular, never persist contacts, app-state snapshots, device lists,
// privacy tokens, or bulk PN <-> LID directories.
function keep(group: string, type: string, name: string) {
  switch (type) {
    case 'pre-key':
    case 'session':
    case 'identity-key':
      return true;
    case 'sender-key':
      return name.startsWith(group + '::');
    case 'sender-key-memory':
      return name === group;
    case 'message-secret':
      return name.startsWith(group + '_');
    default:
      return false;
  }
}

export function authentication(db: DatabaseSync, groupId: string) {
  const row = db.prepare('SELECT creds FROM account WHERE group_id=?').get(groupId);
  if (!row) throw new Error('Invalid WhatsApp account scope');
  const creds: AuthenticationState['creds'] =
    row.creds === null ? initAuthCreds() : JSON.parse(String(row.creds), BufferJSON.reviver);
  const read = db.prepare('SELECT data FROM keys WHERE type=? AND name=?');
  const put = db.prepare('INSERT OR REPLACE INTO keys(type,name,data) VALUES(?,?,?)');
  const remove = db.prepare('DELETE FROM keys WHERE type=? AND name=?');
  const keys: SignalKeyStore = {
    get<T extends SignalDataType>(type: T, names: string[]) {
      const result: Record<string, SignalDataTypeMap[T]> = Object.create(null);
      for (const name of names) {
        const item = read.get(type, name);
        if (item) result[name] = JSON.parse(String(item.data), BufferJSON.reviver);
      }
      return result;
    },
    set(data) {
      transaction(db, () => {
        for (const [type, entries] of Object.entries(data)) {
          for (const [name, value] of Object.entries(entries)) {
            if (!keep(groupId, type, name)) continue;
            if (value === null) remove.run(type, name);
            else put.run(type, name, JSON.stringify(value, BufferJSON.replacer));
          }
        }
      });
    },
    async *listIds(type) {
      for (const row of db.prepare('SELECT name FROM keys WHERE type=?').iterate(type))
        yield String(row.name);
    },
  };
  function save() {
    const me = creds.me;
    const data = {
      ...creds,
      processedHistoryMessages: [],
      additionalData: undefined,
      pairingCode: undefined,
      me: me && { id: me.id, lid: me.lid, phoneNumber: me.phoneNumber },
    };
    db.prepare('UPDATE account SET creds=?').run(JSON.stringify(data, BufferJSON.replacer));
  }
  return { auth: { creds, keys }, save };
}

const digest = (handle: string) => createHash('sha256').update(handle).digest('hex');

export const replyWindowMs = 10 * 60_000;

export function messages(db: DatabaseSync, groupId: string) {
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

  return {
    alternate(jid: string) {
      const row = find(jid);
      const other = jid.endsWith('@lid') ? row?.pn : row?.lid;
      return other ? String(other) : null;
    },
    accept({ event, media, participant, alternate, targetAuthor }: Incoming) {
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
    media(handle: string): MediaRef {
      const row = db.prepare('SELECT reference FROM current WHERE media=?').get(digest(handle));
      if (!row) throw new InvalidCapability('Invalid media handle');
      return JSON.parse(String(row.reference));
    },
  };
}

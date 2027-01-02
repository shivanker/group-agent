import type { DatabaseSync } from 'node:sqlite';
import { isDirectTag, type ChatEvent } from '../shared/event.ts';
import { digest, replyWindowMs } from './queue.ts';

const sweepMs = 60_000;
const maxTries = 10;

type Options = {
  /** Sends the emoji for a message of the group. An empty one takes the reaction off. */
  send: (target: { id: string; participant: string }, emoji: string) => Promise<unknown>;
  ready: () => boolean | Promise<boolean>;
  now?: () => number;
};

// Shows 👀 on a message while the agent works on its reply. Whether it belongs there follows from
// the message itself: its reply handle is unspent and can still be used. So a sent reply, an edit,
// a deletion or a restart needs only another look. Nothing waits for a reaction or hears of a
// failed one. A line or question from a voice call (an ID that starts with voice-) has no WhatsApp
// message to react to.
export function reactions(db: DatabaseSync, { send, ready, now = Date.now }: Options) {
  const pending = new Map<string, Promise<void>>();
  let stopped = false;

  function next(id: string) {
    const row = db
      .prepare(
        `SELECT c.participant,c.kind='delete' AS gone,r.shown,
          (r.wanted AND c.kind='message' AND c.reply IS r.handle AND c.timestamp>=?) AS wanted
        FROM reactions r JOIN current c ON c.id=r.id WHERE r.id=?`,
      )
      .get(now() - replyWindowMs, id);
    if (!row) return;
    if (row.gone || (!row.wanted && !row.shown)) {
      db.prepare('DELETE FROM reactions WHERE id=?').run(id);
      return;
    }
    if (row.wanted === row.shown) return;
    // Recorded before it is sent, so that one with an unknown outcome is taken off too.
    if (row.wanted) db.prepare('UPDATE reactions SET shown=1 WHERE id=?').run(id);
    return { target: { id, participant: String(row.participant) }, on: !!row.wanted };
  }

  async function settle(id: string) {
    while (!stopped && (await ready()) && !stopped) {
      const change = next(id);
      if (!change) return;
      try {
        await send(change.target, change.on ? '👀' : '');
      } catch {
        // The next sweep tries again to take it off, but not forever.
        if (stopped || change.on) return;
        db.prepare('DELETE FROM reactions WHERE id=? AND tries>=?').run(id, maxTries - 1);
        db.prepare('UPDATE reactions SET tries=tries+1 WHERE id=?').run(id);
        return;
      }
      if (stopped) return;
      if (!change.on) db.prepare('UPDATE reactions SET shown=0,tries=0 WHERE id=?').run(id);
    }
  }

  // One change at a time for each message. What to send is decided only once the one before it has
  // ended, so a 👀 can never follow the reply that should have taken it off.
  function wake(id: string) {
    try {
      if (stopped || !db.prepare('SELECT 1 FROM reactions WHERE id=?').get(id)) return;
    } catch {
      return;
    }
    const done = (pending.get(id) ?? Promise.resolve())
      .then(() => settle(id))
      .catch(() => {})
      .finally(() => {
        if (pending.get(id) === done) pending.delete(id);
      });
    pending.set(id, done);
  }

  function set(handle: string, on: boolean) {
    try {
      const row = db
        .prepare(
          on
            ? `INSERT INTO reactions(id,handle) SELECT id,reply FROM current
              WHERE reply=? AND substr(id,1,6)!='voice-'
              ON CONFLICT(id) DO UPDATE SET wanted=1 RETURNING id`
            : 'UPDATE reactions SET wanted=0 WHERE handle=? RETURNING id',
        )
        .get(digest(handle));
      if (row) wake(String(row.id));
    } catch {
      // A reply is worth more than its reaction.
    }
  }

  function sweep() {
    try {
      for (const { id } of db.prepare('SELECT id FROM reactions').all()) wake(String(id));
    } catch {
      // The next one may work.
    }
  }
  const timer = setInterval(sweep, sweepMs).unref();
  sweep();

  return {
    set,
    wake,
    sweep,
    /** Call once the core has the event. An untagged reply waits until the core wants to answer. */
    delivered(event: ChatEvent) {
      if (isDirectTag(event) && event.replyHandle) set(event.replyHandle, true);
      else if (event.kind !== 'message') wake(event.messageId);
    },
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}

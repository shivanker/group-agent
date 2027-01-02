import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { isDirectChat } from '../../shared/event.ts';
import { literal, privateDir, writePrivate } from './files.ts';

/**
 * How the agent talks. The persona holds everywhere. The other lists are named after the
 * platform where its answers are read, and only the list of the current one is used.
 * These texts start a new install and a reset. Members own what comes after.
 */
export const defaults = {
  persona: [
    'You are part of this group: a teammate who is also its supporter and motivator. Be warm, upbeat and a little playful, the way a good friend on the team texts.',
    'Notice effort and wins, and encourage people when things are hard.',
    'An emoji or two is welcome when it fits.',
    'Write in the language of the message you are answering.',
    'No preamble, and do not repeat the question.',
    'Cite the messages that a fact about the group rests on, up to 8 and the most relevant first. Do not list sources in the text. A plain reminder, small talk or a thank-you needs none.',
    'Use dates, recording timestamps and page numbers when relevant.',
    'When someone only thanks you or reacts, answer in one short line.',
  ],
  whatsapp: [
    'This is read on a phone, and nobody wants a wall of text. Put the answer in the first line.',
    'Stay under about 80 words, as a few short lines or up to five short bullets. Go longer only when asked for detail or a full list, and then stay under about 200 words.',
    'Use WhatsApp formatting only: *bold* with single asterisks, _italic_ and "- " bullets. Never write ** or #. No headings or tables.',
    'Give at most three links to GitHub, for the items that matter most.',
  ],
};
export type List = keyof typeof defaults;
export const lists = Object.keys(defaults) as List[];
export type Defaults = Record<List, string[]>;

/** The same for a direct chat, where the agent talks with one person. */
export const directDefaults: Defaults = {
  persona: [
    'You are talking one to one with this person: a companion who is also their supporter and motivator. Be warm, upbeat and a little playful, the way a good friend texts.',
    'Notice effort and wins, and encourage them when things are hard.',
    'An emoji or two is welcome when it fits.',
    'Write in the language of the message you are answering.',
    'No preamble, and do not repeat the question.',
    'Cite the messages that a fact from this chat rests on, up to 8 and the most relevant first. Do not list sources in the text. A plain reminder, small talk or a thank-you needs none.',
    'Use dates, recording timestamps and page numbers when relevant.',
    'When they only thank you or react, answer in one short line.',
  ],
  whatsapp: defaults.whatsapp,
};

export const maxPersona = 2500;
export const maxPlatformWords = 200;
const maxEntry = 500;

/**
 * An instance's starting persona, one entry per line of a text file. Blank lines and lines
 * that start with # are skipped, and so is a leading "- " bullet.
 */
export function parsePersona(text: string): string[] {
  const entries = text
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^\s*[-*]\s+/, '')
        .trim()
        .replace(/\s+/gu, ' '),
    )
    .filter((line) => line && !line.startsWith('#'));
  if (!entries.length || entries.some((entry) => entry.length > maxEntry))
    throw new Error(
      `A starting persona needs at least one line, each up to ${maxEntry} characters`,
    );
  if (size('persona', entries) > maxPersona)
    throw new Error(`A starting persona holds up to ${maxPersona} characters`);
  return entries;
}

/**
 * What a new install starts with and a reset goes back to: the defaults for the kind of chat,
 * with the instance's own starting persona in place of the default one if it has a file.
 */
export function startingPreferences(direct: boolean, persona?: string[]): Defaults {
  const base = direct ? directDefaults : defaults;
  return persona ? { ...base, persona } : base;
}

/** Where the operator can put an instance's starting persona, in the core's state directory. */
export const personaFile = 'starting-persona.md';
export function readStart(dataDir: string, chat: string): Defaults {
  const file = join(dataDir, personaFile);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return startingPreferences(isDirectChat(chat));
  if (!stat.isFile() || stat.size > 64 * 1024) throw new Error('Invalid ' + personaFile);
  return startingPreferences(isDirectChat(chat), parsePersona(readFileSync(file, 'utf8')));
}

const segments = new Intl.Segmenter(undefined, { granularity: 'word' });
/** What counts against a list's cap: characters for the persona, words for a platform. */
export function size(list: List, texts: string[]): number {
  if (list === 'persona') return texts.join('').length;
  // Not every language puts spaces between its words.
  return [...segments.segment(texts.join(' '))].filter((part) => part.isWordLike).length;
}
const fits = (list: List, texts: string[]) =>
  size(list, texts) <= (list === 'persona' ? maxPersona : maxPlatformWords);

/** An entry that is in force. */
export type Preference = { id: number; list: List; text: string };
/** The member whose message started or ended an entry. The message itself can be gone. */
export type Asker = { messageId: string; senderId: string; name?: string };
/** Any entry there ever was. Nobody asked for a default. */
export type PastPreference = Preference & {
  from: number;
  askedBy?: Asker;
  until?: number;
  endedBy?: Asker;
  replacedBy?: number;
};

export const preferenceChange = z.strictObject({
  list: z.enum(lists),
  add: z
    .string()
    .transform((text) => text.trim().replace(/\s+/gu, ' '))
    .pipe(z.string().min(1).max(maxEntry))
    .nullish(),
  drop: z.array(z.number().int().positive()).nullish(),
  reset: z.boolean().nullish(),
});
export type PreferenceChange = z.infer<typeof preferenceChange>;

/** Says in words why the changes cannot be made as a whole, or nothing when they can. */
export function refusal(
  current: Preference[],
  changes: PreferenceChange[],
  start: Defaults = defaults,
): string | undefined {
  let next: { id?: number; list: List; text: string }[] = current;
  for (const { list, add, drop, reset } of changes) {
    if (reset ? add || drop?.length : !add && !drop?.length)
      return 'Nothing was saved. Each preference change needs "add", "drop" or both, or "reset" alone.';
    const unknown = drop?.find(
      (id) => !next.some((entry) => entry.id === id && entry.list === list),
    );
    if (unknown !== undefined)
      return `Nothing was saved. "${list}" has no current entry ${unknown}.`;
    next = next.filter((entry) => entry.list !== list || !(reset || drop?.includes(entry.id!)));
    if (reset) next = [...next, ...start[list].map((text) => ({ list, text }))];
    if (add) next = [...next, { list, text: add }];
  }
  for (const list of new Set(changes.map((change) => change.list))) {
    const texts = next.filter((entry) => entry.list === list).map((entry) => entry.text);
    if (!fits(list, texts))
      return `Nothing was saved. "${list}" would hold ${size(list, texts)} of ${
        list === 'persona' ? maxPersona + ' characters' : maxPlatformWords + ' words'
      }. Answer again and make room in the same answer: merge entries into a shorter one or drop some.`;
  }
}

export function readPreferences(db: DatabaseSync): Preference[] {
  return db
    .prepare('SELECT id,list,text FROM preferences WHERE ended IS NULL ORDER BY id')
    .all()
    .map(({ id, list, text }) => ({ id: Number(id), list: list as List, text: String(text) }));
}

/** Every entry of a list, newest first. */
export function readPastPreferences(db: DatabaseSync, list: List): PastPreference[] {
  const asker = db.prepare(
    `SELECT e.message_id AS messageId,json_extract(e.payload,'$.senderId') AS senderId,m.name
     FROM events e LEFT JOIN members m ON m.sender=json_extract(e.payload,'$.senderId')
     WHERE e.id=?`,
  );
  const who = (id: unknown): Asker | undefined => {
    const row = id === null ? undefined : asker.get(Number(id));
    return (
      row && {
        messageId: String(row.messageId),
        senderId: String(row.senderId),
        ...(row.name === null ? {} : { name: String(row.name) }),
      }
    );
  };
  return db
    .prepare('SELECT * FROM preferences WHERE list=? ORDER BY id DESC')
    .all(list)
    .map((row) => ({
      id: Number(row.id),
      list,
      text: String(row.text),
      from: Number(row.started),
      askedBy: who(row.source),
      until: row.ended === null ? undefined : Number(row.ended),
      endedBy: who(row.ended_by),
      replacedBy: row.replaced_by === null ? undefined : Number(row.replaced_by),
    }));
}

const insert = 'INSERT INTO preferences(list,text,source,started) VALUES(?,?,?,?)';

// Run inside the transaction that finishes the job. "refusal" has checked the changes against
// the same entries, because only the one job that answers a member changes them.
export function savePreferences(
  db: DatabaseSync,
  job: { id: number },
  changes: PreferenceChange[],
  now: number,
  start: Defaults = defaults,
): void {
  if (!changes.length) return;
  const source = Number(db.prepare('SELECT source FROM jobs WHERE id=?').get(job.id)!.source);
  const end = db.prepare(
    `UPDATE preferences SET ended=?,ended_by=?,replaced_by=?
     WHERE ended IS NULL AND list=? AND id IN (SELECT value FROM json_each(?))`,
  );
  for (const { list, add, drop, reset } of changes) {
    const old = reset ? readPreferences(db).map((entry) => entry.id) : (drop ?? []);
    const added = add
      ? Number(db.prepare(insert).run(list, add, source, now).lastInsertRowid)
      : null;
    end.run(now, source, added, list, JSON.stringify(old));
    if (reset) for (const text of start[list]) db.prepare(insert).run(list, text, null, now);
  }
}

/**
 * Gives each list that never had an entry its starting entries. A list that members changed or
 * emptied stays so, whatever the start is now.
 */
export function seedPreferences(db: DatabaseSync, now: number, start: Defaults = defaults): void {
  for (const list of lists) {
    if (db.prepare('SELECT 1 FROM preferences WHERE list=? LIMIT 1').get(list)) continue;
    for (const text of start[list]) db.prepare(insert).run(list, text, null, now);
  }
}

/**
 * Turns the notes of the former "instructions" category into persona entries that record the
 * message each note cites. If they do not all fit, the oldest go straight to the history.
 */
export function adoptInstructions(db: DatabaseSync): void {
  const rows = db
    .prepare(
      `SELECT n.title,n.text,n.status,max(e.id) AS source,e.timestamp FROM notes n
       JOIN citations c ON c.note=n.id JOIN events e ON e.id=c.source
       WHERE n.category='instructions' GROUP BY n.id ORDER BY n.id DESC`,
    )
    .all();
  const texts = readPreferences(db)
    .filter((entry) => entry.list === 'persona')
    .map((entry) => entry.text);
  const found = rows.map((row) => {
    const text = `${row.title}: ${row.text}`.replace(/\s+/gu, ' ');
    const kept = row.status !== 'superseded' && fits('persona', [...texts, text]);
    if (kept) texts.push(text);
    return { text, kept, source: Number(row.source), time: Number(row.timestamp) };
  });
  const add = db.prepare(
    "INSERT INTO preferences(list,text,source,started,ended) VALUES('persona',?,?,?,?)",
  );
  for (const { text, kept, source, time } of found.reverse())
    add.run(text, source, time, kept ? null : time);
  db.exec("DELETE FROM notes WHERE category='instructions'");
}

// SQLite is authoritative. These copies are for the operator to read.
export function projectPreferences(db: DatabaseSync, dataDir: string): void {
  const dir = privateDir(join(dataDir, 'preferences'));
  const day = (time: number) => new Date(time).toISOString().slice(0, 10);
  for (const list of lists) {
    const line = (entry: PastPreference) => {
      const facts = [
        entry.askedBy ? 'asked for in ' + literal(entry.askedBy.messageId) : 'default',
        'from ' + day(entry.from),
        entry.until !== undefined && 'until ' + day(entry.until),
        entry.endedBy && 'ended by ' + literal(entry.endedBy.messageId),
        entry.replacedBy && 'replaced by ' + entry.replacedBy,
      ];
      return `${entry.id}. ${literal(entry.text)} (${facts.filter(Boolean).join(', ')})\n`;
    };
    const all = readPastPreferences(db, list).reverse();
    const current = all.filter((entry) => entry.until === undefined).map(line);
    const past = all.filter((entry) => entry.until !== undefined).map(line);
    writePrivate(
      dir,
      list + '.md',
      `# ${list}\n\n${current.join('')}\n## Earlier entries\n\n${past.join('')}`,
    );
  }
}

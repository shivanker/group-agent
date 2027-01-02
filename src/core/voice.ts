// What the voice on a call knows before the first word: the persona, the core facts, the newest
// notes and the chat of late. It is read aloud from, so it holds no references and no labels.
import { isDirectChat } from '../shared/event.ts';
import { localTime } from '../shared/schedule.ts';
import { clip, memberLabel, visibleText, written } from './evidence.ts';
import type { Memory } from './memory/index.ts';
import { indexPath } from './memory/pages.ts';
import { redactKnown } from './redact.ts';

/** About all that a brief holds. */
export const maxBrief = 12_000;
/** What the persona, the index, the page list and the notes take up together at most. */
const maxKnown = 8_000;
const maxPersonaChars = 2_500;
const maxRecent = 20;
const maxLine = 300;

export type Brief = {
  direct: boolean;
  persona: string[];
  facts: string[];
  pages: { path: string; about: string }[];
  notes: string[];
  recent: { who: string; at: string; text: string }[];
  reason: string | null;
};

/**
 * Builds the brief for a call in this chat. "reason" is why the agent asked for the call, or null
 * when the person rang. It reads the store and writes nothing.
 */
export function voiceBrief(
  memory: Memory,
  chat: string,
  reason: string | null,
  zone = 'UTC',
  now = Date.now(),
): Brief {
  const direct = isDirectChat(chat);
  // Text as a voice can say it: no link, no reference and no label that stands for a person.
  const someone = direct ? 'someone' : 'a member';
  const plain = (text: string) =>
    redactKnown(visibleText(text))
      .replace(written, '[link]')
      .replace(/\s*\[[mu]\d+(?:[\s,;]+[mu]\d+)*\]/g, '')
      .replace(memberLabel, someone)
      .trim();
  const persona: string[] = [];
  let used = 0;
  for (const entry of memory.preferences()) {
    if (entry.list !== 'persona') continue;
    const text = plain(entry.text);
    if (!text || used + text.length > maxPersonaChars) continue;
    persona.push(text);
    used += text.length;
  }
  const pages = memory.pages();
  const facts = (pages.find((page) => page.path === indexPath)?.claims ?? [])
    .map((claim) => plain(claim.text))
    .filter(Boolean);
  const listed = pages
    .filter((page) => page.path !== indexPath)
    .map((page) => ({ path: plain(page.path), about: plain(page.about) }));
  // Newest first, so the oldest are the first to go.
  const notes = memory
    .looseNotes()
    .map((note) => plain(`${note.title}: ${note.text}`))
    .filter(Boolean);
  const size = (value: unknown) => JSON.stringify(value).length;
  while (size([facts, listed, notes]) > maxKnown) {
    if (notes.length) notes.pop();
    else if (listed.length) listed.pop();
    else if (facts.length) facts.pop();
    else break;
  }
  const recent = memory
    .lately(now)
    .slice(-maxRecent)
    .map((item) => ({
      who: item.event.fromMe
        ? 'you'
        : direct
          ? 'them'
          : item.name
            ? clip(plain(item.name), 80)
            : 'a member',
      at: localTime(item.event.timestamp, zone).slice(4).replace(' ', 'T'),
      // A voice note or a file says more than its caption.
      text: clip(plain(item.event.text) || plain(item.derived[0]?.text ?? ''), maxLine),
    }))
    .filter((line) => line.text);
  const brief: Brief = {
    direct,
    persona,
    facts,
    pages: listed,
    notes,
    recent,
    reason: reason === null ? null : clip(plain(reason), 300) || null,
  };
  // The oldest of the chat gives way first, and then the rest as above.
  while (size(brief) > maxBrief && brief.recent.length) brief.recent.shift();
  while (size(brief) > maxBrief && (notes.length || listed.length || facts.length))
    (notes.length ? notes : listed.length ? listed : facts).pop();
  return brief;
}

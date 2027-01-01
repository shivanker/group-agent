// Parses a WhatsApp "Export chat" text file (_chat.txt) into import events.
// Pure and offline: no network, no notes, and imported mentions never qualify as tags. Media is
// only named here. The importer decides which of the named files to attach.
import { createHmac } from 'node:crypto';
import { id, type ChatEvent } from '../shared/event.ts';

export interface ExportOptions {
  groupId: string;
  /** Read 01/02/24 as 1 February (true) or 2 January (false). Year-first dates ignore this. */
  dayFirst: boolean;
  /** Fixed offset of the exporting phone's clock, in minutes east of UTC. DST is not applied. */
  offsetMinutes: number;
  /** Keep messages that consist only of exported media files. The default drops them. */
  media?: boolean;
}

export interface ExportResult {
  events: ChatEvent[];
  /** Entries and stray lines that produced no event: system notices, media, deletions, malformed input. */
  skipped: number;
  /** Line numbers and counts only, never chat content. */
  warnings: string[];
  /** Names of the media files each message refers to, by event ID. Untrusted file names. */
  files: Map<string, string[]>;
  /** The display name the export shows for each pseudonymous sender ID. */
  names: Map<string, string>;
}

/**
 * Largest exported media file an import attaches, and the largest recording or video that is
 * processed. It must fit the core's 64 MiB scratch space.
 */
export const maxImportMedia = 56 * 1024 * 1024;

export function validOffset(minutes: number) {
  return Number.isInteger(minutes) && minutes >= -720 && minutes <= 840;
}

const maxText = 65536;
const bidi = '[\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069]';
const space = '[ \\u00a0\\u202f]';
const date = '(\\d{1,4})([./-])(\\d{1,2})\\2(\\d{1,4})';
const time = `(\\d{1,2})[:.](\\d{2})(?:[:.](\\d{2}))?(?:${space}?([AaPp])\\.?${space}?[Mm]\\.?)?`;
const between = `(?:,${space}*|${space}+)`;
// iOS: "[31/12/2023, 21:05:09] Name: text"; Android: "31/12/2023, 21:05 - Name: text".
const iosHeader = new RegExp(
  `^${bidi}*\\[${bidi}*${date}${between}${time}${bidi}*\\]${space}(.*)$`,
  's',
);
const androidHeader = new RegExp(
  `^${bidi}*${date}${between}${time}${bidi}*${space}[-\\u2013]${space}(.*)$`,
  's',
);

const bidiChars = new RegExp(bidi, 'g');
const editedMarker = /[   ‎]*<This message was edited>$/;
const deleted = /^‎?(?:This message was deleted|You deleted this message)\.?$/;
const pending = /^‎?Waiting for this message\. This may take a while\.?$/;
// Media lines in English exports, plus any whole-line <placeholder> such as localized "<Media omitted>".
const media = [
  /^<[^<>\n]{1,64}>$/,
  /^(?:.* )?(?:image|video|audio|sticker|GIF|document|Contact card) omitted$/,
];
// iOS writes "caption <attached: file>" on one line. Android puts the caption on the next line.
const iosFile = /\u200e?<attached: ([^<>\n]+)>/g;
const androidFile = /^(\S.*) \(file attached\)$/;
// English system notices whose user-chosen text can contain ": ".
const systemSender =
  /\b(?:changed the subject|changed this group's|changed the group|created group)\b/;

class Issues {
  readonly #lines = new Map<string, number[]>();
  readonly #counts: string[] = [];

  add(message: string, line: number): void {
    const lines = this.#lines.get(message);
    if (lines) lines.push(line);
    else this.#lines.set(message, [line]);
  }

  note(message: string): void {
    this.#counts.push(message);
  }

  render(): string[] {
    const shown = 10;
    const byLine = [...this.#lines].map(([message, lines]) => {
      const more = lines.length > shown ? `, +${lines.length - shown} more` : '';
      const label = lines.length === 1 ? 'line' : `${lines.length} lines`;
      return `${message} (${label} ${lines.slice(0, shown).join(', ')}${more})`;
    });
    return [...byLine, ...this.#counts];
  }
}

interface Entry {
  line: number;
  format: 'ios' | 'android';
  match: RegExpExecArray;
  rest: string[];
}

function digest(key: string, ...parts: (string | number)[]): string {
  return createHmac('sha256', key).update(JSON.stringify(parts)).digest('hex').slice(0, 32);
}

function normalizeName(raw: string): string {
  return raw.normalize('NFC').replace(bidiChars, '').replace(/\s+/gu, ' ').trim();
}

function timestamp(
  match: RegExpExecArray,
  dayFirst: boolean,
  offsetMinutes: number,
): number | undefined {
  const [, a = '', , b = '', c = '', h = '', mi = '', s = '0', meridiem] = match;
  let year: number;
  let month: number;
  let day: number;
  if (a.length === 4) {
    if (c.length > 2) return undefined;
    [year, month, day] = [Number(a), Number(b), Number(c)];
  } else {
    if (a.length > 2 || (c.length !== 2 && c.length !== 4)) return undefined;
    year = c.length === 2 ? 2000 + Number(c) : Number(c);
    [day, month] = dayFirst ? [Number(a), Number(b)] : [Number(b), Number(a)];
  }
  let hour = Number(h);
  if (meridiem) {
    if (hour < 1 || hour > 12) return undefined;
    hour = (hour % 12) + (/p/i.test(meridiem) ? 12 : 0);
  } else if (hour > 23) return undefined;
  const minute = Number(mi);
  const second = Number(s);
  if (year < 1970 || minute > 59 || second > 59) return undefined;
  const local = Date.UTC(year, month - 1, day, hour, minute, second);
  const check = new Date(local);
  if (check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return undefined;
  const utc = local - offsetMinutes * 60_000;
  return utc >= 0 ? utc : undefined;
}

/** Turns the lines of a message into its text and media file names, or undefined for a notice. */
function messageContent(lines: string[]): { text: string; files: string[] } | undefined {
  const [first = '', ...rest] = lines;
  const head = first.replace(/^\u200e/, '');
  const joined = lines.join('\n');
  const attached = [...joined.matchAll(iosFile)].map((match) => match[1]!);
  if (attached.length) {
    // What is left is a caption, or the file title and page count WhatsApp writes for documents.
    const text = joined.replace(iosFile, '').replace(editedMarker, '').replace(bidiChars, '');
    return { text: text.trim(), files: attached };
  }
  const file = androidFile.exec(head);
  if (file) return { text: rest.join('\n').replace(editedMarker, '').trim(), files: [file[1]!] };
  if (media.some((pattern) => pattern.test(head))) {
    // The export was made without media. Keep a caption written after the placeholder.
    const caption = rest.join('\n').replace(editedMarker, '');
    return caption.trim() ? { text: caption, files: [] } : undefined;
  }
  // iOS marks notices it writes into a sender's slot with a leading left-to-right mark.
  if (first.startsWith('\u200e')) return undefined;
  const text = joined.replace(editedMarker, '');
  if (deleted.test(text) || pending.test(text) || !text.trim()) return undefined;
  return { text, files: [] };
}

/**
 * Parses an Android or iOS WhatsApp text export. Returns events in file order with origin 'import',
 * pseudonymous sender IDs and message IDs that stay the same when the same messages are parsed
 * again, alone or as part of an overlapping export.
 */
export function parseExport(text: string, options: ExportOptions): ExportResult {
  const { groupId, dayFirst, offsetMinutes } = options;
  id.parse(groupId);
  if (typeof dayFirst !== 'boolean') throw new TypeError('dayFirst must be a boolean');
  if (!validOffset(offsetMinutes)) {
    throw new RangeError('offsetMinutes must be an integer from -720 to 840');
  }

  const issues = new Issues();
  const entries: Entry[] = [];
  let skipped = 0;
  const lines = text.replace(/^﻿/, '').split(/\r\n|\r|\n/);
  while (lines.length > 0 && lines.at(-1) === '') lines.pop();

  lines.forEach((line, index) => {
    const ios = iosHeader.exec(line);
    const match = ios ?? androidHeader.exec(line);
    if (match) entries.push({ line: index + 1, format: ios ? 'ios' : 'android', match, rest: [] });
    else if (entries.length > 0) entries.at(-1)!.rest.push(line);
    else if (line.trim()) {
      issues.add('Ignored text before the first message header', index + 1);
      skipped++;
    }
  });

  let dayFirstOnly = 0;
  let monthFirstOnly = 0;
  let ambiguousOrder = 0;
  for (const { match } of entries) {
    const [, a = '', , b = ''] = match;
    if (a.length === 4) continue;
    if (Number(a) > 12 && Number(b) <= 12) dayFirstOnly++;
    else if (Number(b) > 12 && Number(a) <= 12) monthFirstOnly++;
    else ambiguousOrder++;
  }
  const format = entries[0]?.format;

  const events: ChatEvent[] = [];
  const files = new Map<string, string[]>();
  const names = new Map<string, string>();
  const occurrences = new Map<string, number>();
  let last = -Infinity;
  for (const entry of entries) {
    if (entry.format !== format)
      issues.add('Header format differs from the first message', entry.line);
    const time = timestamp(entry.match, dayFirst, offsetMinutes);
    if (time === undefined) {
      issues.add(
        'Skipped a message with an invalid date or time for the chosen day order',
        entry.line,
      );
      skipped++;
      continue;
    }
    const body = entry.match[9] ?? '';
    const colon = body.indexOf(': ');
    // Notices have no "Name: " prefix, or iOS starts them with a left-to-right mark.
    if (colon <= 0 || body.startsWith('‎') || systemSender.test(body.slice(0, colon))) {
      skipped++;
      continue;
    }
    const sender = normalizeName(body.slice(0, colon));
    const parsed = messageContent([body.slice(colon + 2), ...entry.rest]);
    const attached = parsed?.files ?? [];
    const content = parsed?.text ?? '';
    if (!sender || !parsed || (!content && !(options.media && attached.length))) {
      skipped++;
      continue;
    }
    if (content.length > maxText) {
      issues.add(`Skipped a message longer than ${maxText} characters`, entry.line);
      skipped++;
      continue;
    }
    if (time < last) issues.add('Message is earlier than the one before it', entry.line);
    last = Math.max(last, time);

    const senderId = `wa-import-user-${digest(groupId, 'sender', sender)}`;
    // Identical repeats from one sender in one minute stay distinct by their order in the file.
    // File names keep media without a caption distinct. Text-only messages keep their old IDs.
    const key = JSON.stringify([time, senderId, content, ...attached]);
    const occurrence = occurrences.get(key) ?? 0;
    occurrences.set(key, occurrence + 1);
    if (occurrence > 0) issues.add('Kept a repeat of an identical earlier message', entry.line);
    const messageId = `wa-import-${digest(groupId, 'message', time, senderId, content, occurrence, ...attached)}`;
    names.set(senderId, sender);
    if (attached.length) files.set(`${messageId}-message`, attached);
    events.push({
      eventId: `${messageId}-message`,
      groupId,
      messageId,
      senderId,
      timestamp: time,
      kind: 'message',
      origin: 'import',
      fromMe: false,
      forwarded: false,
      text: content,
      mentions: [],
      mentionsSelf: false,
      attachments: [],
    });
  }

  if (dayFirstOnly > 0 && monthFirstOnly > 0) {
    issues.note(
      `Dates conflict: ${dayFirstOnly} fit only day-first order and ${monthFirstOnly} fit only month-first order`,
    );
  } else if (!dayFirst && dayFirstOnly > 0) {
    issues.note(`${dayFirstOnly} dates fit only day-first order, but dayFirst is false`);
  } else if (dayFirst && monthFirstOnly > 0) {
    issues.note(`${monthFirstOnly} dates fit only month-first order, but dayFirst is true`);
  } else if (ambiguousOrder > 0 && dayFirstOnly === 0 && monthFirstOnly === 0) {
    issues.note(
      `Day and month order is not confirmed by any of ${ambiguousOrder} dates; using dayFirst=${dayFirst}`,
    );
  }
  return { events, skipped, warnings: issues.render(), files, names };
}

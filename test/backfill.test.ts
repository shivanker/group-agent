import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseExport } from '../src/core/backfill.ts';
import { eventSchema, isDirectTag } from '../src/shared/event.ts';

// Synthetic exports only. U+200E is the left-to-right mark, U+202F the narrow no-break space.
const lrm = '‎';
const nnbsp = ' ';
const groupId = '120363000000000000@g.us';
const utc = Date.UTC;

const android12h = [
  `12/31/23, 9:05${nnbsp}PM - Messages and calls are end-to-end encrypted. No one outside of this chat, not even WhatsApp, can read or listen to them. Tap to learn more.`,
  `12/31/23, 9:05${nnbsp}PM - Alice Example created group "Release crew"`,
  `12/31/23, 9:06${nnbsp}PM - Alice Example added Bob`,
  `12/31/23, 9:07${nnbsp}PM - Alice Example changed the subject from "Crew" to "Release: v2"`,
  `12/31/23, 9:08${nnbsp}PM - Alice Example: Shall we ship on Friday?`,
  'Second line',
  '',
  'Fourth line after a blank one',
  `12/31/23, 9:09${nnbsp}PM - Bob: <Media omitted>`,
  `12/31/23, 9:10${nnbsp}PM - Bob: This message was deleted`,
  `12/31/23, 9:11${nnbsp}PM - Bob: Monday works better <This message was edited>`,
  `12/31/23, 9:12${nnbsp}PM - Bob: IMG-20231231-WA0001.jpg (file attached)`,
  'Revised schedule',
  `1/1/24, 12:01${nnbsp}AM - ~${nnbsp}Carol: @15550000000 happy new year`,
  '',
].join('\n');

const ios24h = [
  `[31/12/2023, 21:05:09] Release crew: ${lrm}Messages and calls are end-to-end encrypted. No one outside of this chat, not even WhatsApp, can read or listen to them.`,
  `[31/12/2023, 21:05:09] ${lrm}Alice Example created group “Release crew”`,
  `${lrm}[31/12/2023, 21:06:00] Alice Example: ${lrm}image omitted`,
  `${lrm}[31/12/2023, 21:06:30] Bob: ${lrm}<attached: 00000012-PHOTO-2023-12-31-21-06-30.jpg>`,
  `[31/12/2023, 21:07:00] Bob: Plan is Monday`,
  'Confirmed with the team',
  `[31/12/2023, 21:08:00] Bob: ${lrm}This message was deleted.`,
  `[31/12/2023, 21:09:00] ‪+44 7700 900123‬: שלום ${lrm}ok`,
  `[31/12/2023, 21:10:00] Alice Example: Fixed it${lrm}<This message was edited>`,
].join('\r\n');

test('parses an Android 12-hour export with multiline text and skips notices and media', () => {
  const { events, skipped, warnings } = parseExport(android12h, {
    groupId,
    dayFirst: false,
    offsetMinutes: 0,
  });
  assert.deepEqual(
    events.map((event) => [event.timestamp, event.text]),
    [
      [
        utc(2023, 11, 31, 21, 8),
        'Shall we ship on Friday?\nSecond line\n\nFourth line after a blank one',
      ],
      [utc(2023, 11, 31, 21, 11), 'Monday works better'],
      [utc(2023, 11, 31, 21, 12), 'Revised schedule'],
      [utc(2024, 0, 1, 0, 1), '@15550000000 happy new year'],
    ],
  );
  assert.equal(skipped, 6);
  assert.equal(events[1]!.senderId, events[2]!.senderId);
  assert.notEqual(events[0]!.senderId, events[1]!.senderId);
  assert.deepEqual(warnings, []);
});

test('parses an iOS 24-hour export with bidi marks, seconds and CRLF line ends', () => {
  const { events, skipped, warnings } = parseExport('﻿' + ios24h, {
    groupId,
    dayFirst: true,
    offsetMinutes: 60,
  });
  assert.deepEqual(
    events.map((event) => [event.timestamp, event.text]),
    [
      [utc(2023, 11, 31, 20, 7), 'Plan is Monday\nConfirmed with the team'],
      [utc(2023, 11, 31, 20, 9), `שלום ${lrm}ok`],
      [utc(2023, 11, 31, 20, 10), 'Fixed it'],
    ],
  );
  assert.equal(skipped, 5);
  assert.deepEqual(warnings, []);
});

test('imported events are valid, never tags and carry no names', () => {
  const { events } = parseExport(android12h, { groupId, dayFirst: false, offsetMinutes: 0 });
  for (const event of events) {
    assert.deepEqual(eventSchema.parse(event), event);
    assert.equal(event.origin, 'import');
    assert.equal(isDirectTag({ ...event, mentionsSelf: true, mentions: ['x'] }), false);
    assert.deepEqual([event.mentions, event.attachments, event.quotedId], [[], [], undefined]);
    assert.match(event.senderId, /^wa-import-user-[0-9a-f]{32}$/);
    assert.doesNotMatch(
      JSON.stringify([event.senderId, event.messageId, event.eventId]),
      /alice|bob|carol/i,
    );
  }
});

test('sender IDs are stable per group and ignore bidi and spacing differences', () => {
  const one = (name: string, group = groupId) =>
    parseExport(`1/2/24, 10:00 - ${name}: hi`, {
      groupId: group,
      dayFirst: false,
      offsetMinutes: 0,
    }).events[0]!.senderId;
  assert.equal(one('Alice'), one(`‪Alice‬`));
  assert.equal(one('Dana  Example'), one(`Dana${nnbsp}Example`));
  assert.notEqual(one('Alice'), one('Alicia'));
  assert.notEqual(one('Alice'), one('Alice', 'other-group@g.us'));
});

test('keeps identical repeats with IDs that are stable across reruns and overlapping exports', () => {
  const lines = [
    '02/01/2024, 10:00 - Bob: ok',
    '02/01/2024, 10:00 - Bob: ok',
    '02/01/2024, 10:00 - Alice: ok',
    '02/01/2024, 10:01 - Bob: ok',
    '02/01/2024, 10:02 - Bob: later',
  ];
  const options = { groupId, dayFirst: true, offsetMinutes: 0 };
  const full = parseExport(lines.join('\n'), options);
  const ids = full.events.map((event) => event.messageId);
  assert.equal(new Set(ids).size, 5);
  assert.equal(new Set(full.events.map((event) => event.eventId)).size, 5);
  assert.deepEqual(
    parseExport(lines.join('\n'), options).events.map((e) => e.messageId),
    ids,
  );
  // An older export that stops after the first repeat shares its IDs with the newer one.
  const older = parseExport(lines.slice(0, 1).join('\n'), options);
  assert.deepEqual(
    older.events.map((e) => e.messageId),
    ids.slice(0, 1),
  );
  const newer = parseExport(lines.slice(2).join('\n'), options);
  assert.deepEqual(
    newer.events.map((e) => e.messageId),
    ids.slice(2),
  );
  assert.deepEqual(full.warnings, [
    'Kept a repeat of an identical earlier message (line 2)',
    'Day and month order is not confirmed by any of 5 dates; using dayFirst=true',
  ]);
  const other = parseExport(lines.join('\n'), { ...options, groupId: 'other-group@g.us' });
  assert.equal(other.events.filter((e) => ids.includes(e.messageId)).length, 0);
});

test('reads two- and four-digit years, year-first dates, dots and a.m./p.m.', () => {
  const parse = (line: string, dayFirst = true) =>
    parseExport(line, { groupId, dayFirst, offsetMinutes: 0 }).events[0]?.timestamp;
  assert.equal(parse('31.12.23, 21:05 - A: x'), utc(2023, 11, 31, 21, 5));
  assert.equal(parse('31/12/2023 21:05 - A: x'), utc(2023, 11, 31, 21, 5));
  assert.equal(parse('2023-12-31, 21:05 - A: x', false), utc(2023, 11, 31, 21, 5));
  assert.equal(parse('[2023/12/31 21:05:07] A: x'), utc(2023, 11, 31, 21, 5, 7));
  assert.equal(parse('5/6/24, 9:05 p.m. - A: x'), utc(2024, 5, 5, 21, 5));
  assert.equal(parse('5/6/24, 9:05 p.m. - A: x', false), utc(2024, 4, 6, 21, 5));
  assert.equal(parse(`[5/6/24, 12:30:00${nnbsp}AM] A: x`), utc(2024, 5, 5, 0, 30));
  assert.equal(parse('[5/6/24, 12:30:00 pm] A: x'), utc(2024, 5, 5, 12, 30));
  assert.equal(parse('31/12/2023, 21:05 – A: x'), utc(2023, 11, 31, 21, 5));
});

test('applies a fixed offset east of UTC', () => {
  const at = (offsetMinutes: number) =>
    parseExport('01/01/2024, 00:30 - A: x', { groupId, dayFirst: true, offsetMinutes }).events[0]!
      .timestamp;
  assert.equal(at(330), utc(2023, 11, 31, 19, 0));
  assert.equal(at(-300), utc(2024, 0, 1, 5, 30));
});

test('warns about malformed and ambiguous input by line number without echoing content', () => {
  const secret = 'Zebra-Secret';
  const input = [
    `${secret} preamble`,
    '',
    `13/01/2024, 10:00 - ${secret}: first`,
    `12/01/2024, 25:00 - ${secret}: bad hour`,
    `30/02/2024, 10:00 - ${secret}: bad day`,
    `[14/01/2024, 10:00:00] ${secret}: other format`,
    `11/01/2024, 10:00 - ${secret}: too long`,
    'x'.repeat(65537),
  ].join('\n');
  const { events, skipped, warnings } = parseExport(input, {
    groupId,
    dayFirst: false,
    offsetMinutes: 0,
  });
  assert.equal(events.length, 0);
  assert.equal(skipped, 6);
  for (const warning of warnings) assert.doesNotMatch(warning, /zebra|secret|xxx/i);
  assert.deepEqual(warnings, [
    'Ignored text before the first message header (line 1)',
    'Skipped a message with an invalid date or time for the chosen day order (4 lines 3, 4, 5, 6)',
    'Header format differs from the first message (line 6)',
    'Skipped a message longer than 65536 characters (line 7)',
    '3 dates fit only day-first order, but dayFirst is false',
  ]);
});

test('warns when day order is unconfirmed, conflicting, or when times go backwards', () => {
  const warn = (lines: string[], dayFirst = true) =>
    parseExport(lines.join('\n'), { groupId, dayFirst, offsetMinutes: 0 }).warnings;
  assert.deepEqual(warn(['01/02/2024, 10:00 - A: x', '02/02/2024, 10:00 - A: y']), [
    'Day and month order is not confirmed by any of 2 dates; using dayFirst=true',
  ]);
  assert.deepEqual(warn(['13/01/2024, 10:00 - A: x', '01/13/2024, 10:00 - A: y']), [
    'Skipped a message with an invalid date or time for the chosen day order (line 2)',
    'Dates conflict: 1 fit only day-first order and 1 fit only month-first order',
  ]);
  assert.deepEqual(warn(['13/01/2024, 10:00 - A: x', '13/01/2024, 09:00 - A: y']), [
    'Message is earlier than the one before it (line 2)',
  ]);
  assert.deepEqual(warn(['2024-01-02, 10:00 - A: x']), []);
});

test('caps listed line numbers in a warning', () => {
  const lines = Array.from({ length: 13 }, (_, i) =>
    i === 0 ? '13/01/2024, 10:00 - A: x' : 'junk',
  );
  const { warnings, skipped } = parseExport(lines.reverse().join('\n'), {
    groupId,
    dayFirst: true,
    offsetMinutes: 0,
  });
  assert.equal(skipped, 12);
  assert.deepEqual(warnings, [
    'Ignored text before the first message header (12 lines 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, +2 more)',
  ]);
});

test('rejects invalid options', () => {
  const parse = (options: object) =>
    parseExport('', { groupId, dayFirst: true, offsetMinutes: 0, ...options });
  assert.throws(() => parse({ groupId: 'has space' }));
  assert.throws(() => parse({ offsetMinutes: 30.5 }), RangeError);
  assert.throws(() => parse({ offsetMinutes: 900 }), RangeError);
  assert.deepEqual(parse({}), {
    events: [],
    skipped: 0,
    warnings: [],
    files: new Map(),
    names: new Map(),
  });
});

test('names media files and senders, and keeps media without a caption only when asked', () => {
  const parse = (text: string, dayFirst: boolean, media: boolean) =>
    parseExport(text, { groupId, dayFirst, offsetMinutes: 0, media });
  const ios = [
    `[31/12/2023, 21:06:30] Bob: ${lrm}<attached: 00000012-PHOTO-2023-12-31-21-06-30.jpg>`,
    `[31/12/2023, 21:07:00] Bob: Door sign ${lrm}<attached: 00000013-PHOTO-2023-12-31-21-07-00.jpg>`,
    `[31/12/2023, 21:08:00] Alice Example: Plan.pdf • ${lrm}2 pages ${lrm}<attached: 00000014-Plan.pdf>`,
    `[31/12/2023, 21:09:00] Alice Example: ${lrm}<attached: 00000015-AUDIO-2023-12-31-21-09-00.opus>`,
  ].join('\n');
  const kept = parse(ios, true, true);
  assert.deepEqual(
    kept.events.map((event) => [event.text, kept.files.get(event.eventId)]),
    [
      ['', ['00000012-PHOTO-2023-12-31-21-06-30.jpg']],
      ['Door sign', ['00000013-PHOTO-2023-12-31-21-07-00.jpg']],
      ['Plan.pdf • 2 pages', ['00000014-Plan.pdf']],
      ['', ['00000015-AUDIO-2023-12-31-21-09-00.opus']],
    ],
  );
  assert.deepEqual([...kept.names.values()], ['Bob', 'Alice Example']);
  assert.ok(kept.events.every((event) => !event.attachments.length && !('senderName' in event)));
  assert.equal(new Set(kept.events.map((event) => event.messageId)).size, 4);

  const text = parse(ios, true, false);
  assert.deepEqual(
    text.events.map((event) => event.text),
    ['Door sign', 'Plan.pdf • 2 pages'],
  );
  assert.equal(text.skipped, 2);
  // A caption has the same ID with or without media, so a rerun cannot import it twice.
  assert.equal(text.events[0]!.messageId, kept.events[1]!.messageId);

  const android = parse(android12h, false, true);
  const photo = android.events.find((event) => event.text === 'Revised schedule')!;
  assert.deepEqual(android.files.get(photo.eventId), ['IMG-20231231-WA0001.jpg']);
});

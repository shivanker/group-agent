// Wall-clock times and five-field cron expressions in a named time zone.
// Local times are handled as "wall" milliseconds: the same fields read as UTC.

const formats = new Map<string, Intl.DateTimeFormat>();
function format(zone: string) {
  let found = formats.get(zone);
  if (!found) {
    found = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
    });
    formats.set(zone, found);
  }
  return found;
}

export function validZone(zone: string): boolean {
  try {
    format(zone);
    return /^[A-Za-z0-9_+/-]{1,64}$/.test(zone);
  } catch {
    return false;
  }
}

function wall(time: number, zone: string): number {
  const part: Record<string, number> = {};
  for (const { type, value } of format(zone).formatToParts(time)) part[type] = Number(value);
  return Date.UTC(part.year!, part.month! - 1, part.day, part.hour, part.minute);
}

// A local time that a clock change skips runs that much later. One that occurs twice runs once.
function instant(local: number, zone: string): number {
  const first = local - (wall(local, zone) - local);
  const second = local - (wall(first, zone) - first);
  return wall(second, zone) === local ? second : Math.max(first, second);
}

/** A local time such as "Thu 2026-12-17 09:00". */
export function localTime(time: number, zone: string): string {
  const local = new Date(wall(time, zone));
  return (
    ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][local.getUTCDay()] +
    ' ' +
    local.toISOString().slice(0, 16).replace('T', ' ')
  );
}

/** Reads "2026-12-17T09:00" as local time in the zone, or as given with a Z or +05:30 suffix. */
export function parseTime(text: string, zone: string): number | undefined {
  const match = text
    .trim()
    .match(/^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)(?::\d\d(?:\.\d+)?)?(Z|[+-]\d\d:\d\d)?$/i);
  if (!match) return;
  const [year, month, day, hour, minute] = match.slice(1, 6).map(Number) as number[];
  const local = Date.UTC(year!, month! - 1, day, hour, minute);
  // Date.UTC rolls 31 February over into March. Refuse it instead.
  if (new Date(local).toISOString().slice(0, 16) !== text.trim().slice(0, 16).replace(' ', 'T'))
    return;
  const time = match[6]
    ? Date.parse(text.trim().replace(' ', 'T').toUpperCase())
    : instant(local, zone);
  return Number.isFinite(time) ? time : undefined;
}

export type Cron = {
  minutes: number[];
  hours: number[];
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  /** Cron runs on either match when both the day and the weekday are restricted. */
  either: boolean;
};

const numbered = (names: string, first: number) =>
  new Map(names.split(' ').map((name, index) => [name, index + first]));
const months = numbered('jan feb mar apr may jun jul aug sep oct nov dec', 1);
const weekdays = numbered('sun mon tue wed thu fri sat', 0);
const ranges = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
] as const;

function field(text: string, index: number): number[] {
  const [low, high] = ranges[index]!;
  const named = index === 3 ? months : index === 4 ? weekdays : undefined;
  const number = (value: string) => {
    const found = named?.get(value.toLowerCase()) ?? (/^\d{1,2}$/.test(value) ? +value : NaN);
    if (!(found >= low && found <= high)) throw new Error('Invalid cron value');
    return found;
  };
  const values = new Set<number>();
  for (const part of text.split(',')) {
    if (!/^(\*|\w+(-\w+)?)(\/\d+)?$/.test(part)) throw new Error('Invalid cron value');
    const [range, step = '1'] = part.split('/', 2) as [string, string?];
    if (!/^[1-9]\d?$/.test(step)) throw new Error('Invalid cron step');
    const [from, to] = range.split('-', 2) as [string, string?];
    const start = from === '*' ? low : number(from);
    // "5/15" means every 15 from 5 on.
    const open = from === '*' || (to === undefined && part.includes('/'));
    const end = open ? high : to === undefined ? start : number(to);
    if (end < start) throw new Error('Invalid cron range');
    // Sunday is both 0 and 7.
    for (let value = start; value <= end; value += +step)
      values.add(index === 4 ? value % 7 : value);
  }
  return [...values].sort((a, b) => a - b);
}

/** Parses "minute hour day month weekday" with lists, ranges, steps and English names. */
export function parseCron(text: string): Cron {
  const parts = text.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error('A cron expression has five fields');
  const [minutes, hours, days, inMonths, onWeekdays] = parts.map(field) as [
    number[],
    number[],
    number[],
    number[],
    number[],
  ];
  return {
    minutes,
    hours,
    days: new Set(days),
    months: new Set(inMonths),
    weekdays: new Set(onWeekdays),
    either: !parts[2]!.startsWith('*') && !parts[4]!.startsWith('*'),
  };
}

/** The first run strictly after a time, or undefined if there is none within eight years. */
export function nextRun(cron: Cron, after: number, zone: string): number | undefined {
  const start = wall(after, zone);
  const day = 24 * 3600_000;
  for (let date = start - (start % day), count = 0; count < 8 * 366; date += day, count++) {
    const local = new Date(date);
    const onDay = cron.days.has(local.getUTCDate());
    const onWeekday = cron.weekdays.has(local.getUTCDay());
    if (!cron.months.has(local.getUTCMonth() + 1)) continue;
    if (cron.either ? !onDay && !onWeekday : !onDay || !onWeekday) continue;
    for (const hour of cron.hours)
      for (const minute of cron.minutes) {
        const candidate = date + hour * 3600_000 + minute * 60_000;
        if (candidate < start) continue;
        const time = instant(candidate, zone);
        if (time > after) return time;
      }
  }
  return;
}

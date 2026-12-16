import type { DatabaseSync } from 'node:sqlite';
import { nextRun, parseCron } from '../../shared/schedule.ts';

export const maxSchedules = 20;

export type Schedule = {
  id: number;
  /** The message that asked for it. */
  messageId: string;
  /** The agent's own instruction for the run. */
  task: string;
  /** Absent for a single run. */
  cron?: string;
  zone: string;
  /** Absent once no run is left. */
  next?: number;
  until?: number;
  /** A note the last run left for the next one. */
  memo?: string;
  runs: number;
};
export type NewSchedule = Pick<Schedule, 'task' | 'zone' | 'cron' | 'until'> & { next: number };
/** What a finished reply or run changes. A job that fails or is replaced changes nothing. */
export type ScheduleChanges = { add?: NewSchedule[]; cancel?: number[]; memo?: string };

const columns = `s.id,s.task,s.cron,s.zone,s.next,s.until,s.memo,s.runs,e.message_id
  FROM schedules s JOIN active e ON e.id=s.source`;

function schedule(row: Record<string, unknown>): Schedule {
  return {
    id: Number(row.id),
    messageId: String(row.message_id),
    task: String(row.task),
    zone: String(row.zone),
    runs: Number(row.runs),
    ...(typeof row.cron === 'string' ? { cron: row.cron } : {}),
    ...(row.next === null ? {} : { next: Number(row.next) }),
    ...(row.until === null ? {} : { until: Number(row.until) }),
    ...(typeof row.memo === 'string' ? { memo: row.memo } : {}),
  };
}

export function readSchedules(db: DatabaseSync): Schedule[] {
  return db
    .prepare(`SELECT ${columns} WHERE s.status='active' ORDER BY s.next,s.id`)
    .all()
    .map(schedule);
}

export function readSchedule(db: DatabaseSync, id: number): Schedule | undefined {
  const row = db.prepare(`SELECT ${columns} WHERE s.id=?`).get(id);
  return row && schedule(row);
}

// Run inside the transaction that finishes the job. Cancelling also stops a run in progress,
// unless it is already posting.
export function saveSchedules(
  db: DatabaseSync,
  job: { id: number; schedule?: Schedule },
  changes: ScheduleChanges,
): void {
  if (job.schedule)
    db.prepare('UPDATE schedules SET runs=runs+1,memo=coalesce(?,memo) WHERE id=?').run(
      changes.memo ?? null,
      job.schedule.id,
    );
  for (const id of changes.cancel ?? []) {
    db.prepare(
      "UPDATE schedules SET status='cancelled',next=NULL WHERE id=? AND status='active'",
    ).run(id);
    db.prepare(
      "UPDATE jobs SET status='cancelled',reason='Schedule cancelled' WHERE schedule=? AND status IN ('queued','running')",
    ).run(id);
  }
  if (!changes.add?.length) return;
  const source = Number(db.prepare('SELECT source FROM jobs WHERE id=?').get(job.id)!.source);
  const active = db.prepare("SELECT count(*) AS n FROM schedules WHERE status='active'").get()!.n;
  const add = db.prepare(
    'INSERT INTO schedules(source,task,cron,zone,next,until) VALUES(?,?,?,?,?,?)',
  );
  for (const item of changes.add.slice(0, Math.max(0, maxSchedules - Number(active))))
    add.run(source, item.task, item.cron ?? null, item.zone, item.next, item.until ?? null);
}

// Queue one run for each schedule whose time has come, then move it to its next time. Runs
// missed while the core was down collapse into one, and a slow run is never doubled.
// The caller supplies the transaction.
export function queueDue(db: DatabaseSync, now: number): number {
  const due = db
    .prepare(
      `SELECT s.id,s.source,s.cron,s.zone,s.until FROM schedules s JOIN active e ON e.id=s.source
       WHERE s.status='active' AND s.next<=? ORDER BY s.next,s.id`,
    )
    .all(now);
  for (const row of due) {
    const busy = db
      .prepare("SELECT 1 FROM jobs WHERE schedule=? AND status IN ('queued','running')")
      .get(row.id!);
    if (!busy)
      db.prepare("INSERT INTO jobs(source,kind,priority,schedule) VALUES(?,'scheduled',0,?)").run(
        row.source!,
        row.id!,
      );
    const next =
      typeof row.cron === 'string'
        ? nextRun(parseCron(row.cron), now, String(row.zone))
        : undefined;
    const over = next === undefined || (row.until !== null && next > Number(row.until));
    db.prepare('UPDATE schedules SET status=?,next=? WHERE id=?').run(
      over ? 'done' : 'active',
      over ? null : next,
      row.id!,
    );
  }
  return due.length;
}

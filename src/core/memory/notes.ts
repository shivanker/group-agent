import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { id } from '../../shared/event.ts';
import { literal, privateDir, writePrivate } from './files.ts';
import { transaction } from './store.ts';

const categories = ['people', 'projects', 'decisions', 'open'] as const;
const noteSchema = z.strictObject({
  category: z.enum(categories),
  title: z.string().trim().min(1),
  text: z.string().trim().min(1),
  sourceIds: z.array(id).min(1),
  status: z.enum(['proposed', 'confirmed', 'superseded']),
});
export type Note = z.infer<typeof noteSchema>;
/** A stored note with the time its newest source message was written. */
export type DatedNote = Note & { time: number };

export function readNotes(db: DatabaseSync): DatedNote[] {
  return db
    .prepare(
      `SELECT category,title,text,status,sources,
        (SELECT max(e.timestamp) FROM citations c JOIN events e ON e.id=c.source WHERE c.note=n.id)
          AS time
      FROM notes n ORDER BY id DESC`,
    )
    .all()
    .map(({ category, title, text, status, sources, time }) => ({
      category: category as Note['category'],
      title: String(title),
      text: String(text),
      status: status as Note['status'],
      sourceIds: JSON.parse(String(sources)),
      time: Number(time),
    }));
}

// Callers recheck the generating job immediately before writing. Bind each citation to the exact current revision.
export function saveNotes(db: DatabaseSync, input: Note[]): void {
  transaction(db, () => {
    // Keep competing claims distinct. A status update identifies an existing
    // claim by category, title, body and the same set of sources.
    const put = db.prepare(
      `INSERT INTO notes(category,title,text,status,sources) VALUES (?,?,?,?,?)
      ON CONFLICT(category,title,text,sources) DO UPDATE SET status=excluded.status
      RETURNING id`,
    );
    const lookup = db.prepare('SELECT id FROM active WHERE message_id=?');
    const cite = db.prepare('INSERT OR IGNORE INTO citations(note,source) VALUES(?,?)');
    for (const item of input) {
      const note = noteSchema.parse(item);
      const ids = [...new Set(note.sourceIds)].sort();
      const row = put.get(note.category, note.title, note.text, note.status, JSON.stringify(ids));
      for (const messageId of ids) {
        const revision = lookup.get(messageId);
        if (!revision) throw new Error('Unknown or deleted note source');
        cite.run(row!.id!, revision.id!);
      }
    }
  });
}

function render(note: Note): string {
  const body = note.text
    .split(/\r\n?|\n/)
    .map((line) => '    ' + line)
    .join('\n');
  return `## ${literal(note.title)} (${note.status})\n\n${body}\n\nSources: ${note.sourceIds.map(literal).join(', ')}\n\n`;
}

// SQLite is authoritative. Rebuild at startup to repair interrupted renames.
export function projectNotes(db: DatabaseSync, dataDir: string, only?: Note['category']): void {
  const dir = privateDir(join(dataDir, 'notes'));
  // An older version kept preferences here. They live in their own lists now.
  rmSync(join(dir, 'instructions.md'), { force: true });
  const notes = readNotes(db);
  for (const category of categories) {
    if (only && only !== category) continue;
    const body = notes
      .filter((n) => n.category === category)
      .map(render)
      .join('');
    writePrivate(dir, category + '.md', '# ' + category + '\n\n' + body);
  }
}

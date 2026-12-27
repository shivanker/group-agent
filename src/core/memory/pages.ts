import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { literal, privateDir, writePrivate } from './files.ts';

/** One thing the agent holds to be so, with the messages behind it. */
export type Claim = { text: string; sourceIds: string[] };
/**
 * One page of what the agent knows. "index.md" holds the core facts. The other pages have a line
 * in the index that says what they are about. It is empty after a fact was taken off the page.
 */
export type Page = { path: string; about: string; claims: Claim[] };

export const indexPath = 'index.md';
export const maxPage = 4000;
export const maxIndex = 4000;

const folders = ['people', 'projects'];
const valid = new RegExp(
  `^(?:(?:index|decisions|open)|(?:${folders.join('|')})/[\\p{L}\\p{N}][\\p{L}\\p{M}\\p{N}-]{0,49})\\.md$`,
  'u',
);
/** The one way to write a page's path, or nothing if there can be no such page. */
export function pagePath(text: string): string | undefined {
  const path = text.trim().normalize('NFC').toLowerCase();
  return valid.test(path) ? path : undefined;
}

export const pageSize = (page: Page) =>
  page.claims.reduce((sum, claim) => sum + claim.text.length, 0);
/** The core facts and a line for every other page. */
export const indexSize = (pages: Page[]) =>
  pages.reduce(
    (sum, page) =>
      sum + (page.path === indexPath ? pageSize(page) : page.path.length + page.about.length),
    0,
  );

export function readPages(db: DatabaseSync): Page[] {
  return db
    .prepare('SELECT path,about,claims FROM pages WHERE head=1 ORDER BY path')
    .all()
    .map((row) => ({
      path: String(row.path),
      about: String(row.about),
      claims: JSON.parse(String(row.claims)),
    }));
}

// The caller supplies the transaction. A page without claims is gone. Earlier versions stay.
export function savePage(db: DatabaseSync, { path, about, claims }: Page, now: number): void {
  const active = db.prepare('SELECT 1 FROM active WHERE message_id=?');
  for (const id of claims.flatMap((claim) => claim.sourceIds))
    if (!active.get(id)) throw new Error('Unknown or deleted page source');
  db.prepare('UPDATE pages SET head=0 WHERE path=? AND head=1').run(path);
  if (claims.length)
    db.prepare('INSERT INTO pages(path,about,claims,time) VALUES(?,?,?,?)').run(
      path,
      about,
      JSON.stringify(claims),
      now,
    );
}

/**
 * Takes everything off the pages that rests on a message which changed or is gone, whatever else
 * supports it: nobody can tell which words came from it. Notes on the messages that remain are
 * folded in again. Returns whether a page changed.
 */
export function forgetClaims(db: DatabaseSync, messageId: string, now: number): boolean {
  const remaining = new Set<string>();
  let changed = false;
  for (const page of readPages(db)) {
    const lost = page.claims.filter((claim) => claim.sourceIds.includes(messageId));
    if (!lost.length) continue;
    changed = true;
    for (const id of lost.flatMap((claim) => claim.sourceIds)) remaining.add(id);
    const claims = page.claims.filter((claim) => !lost.includes(claim));
    savePage(db, { path: page.path, about: '', claims }, now);
  }
  db.prepare(
    `UPDATE notes SET state='new' WHERE state='filed' AND id IN (
       SELECT c.note FROM citations c JOIN active e ON e.id=c.source
       WHERE e.message_id IN (SELECT value FROM json_each(?)))`,
  ).run(JSON.stringify([...remaining]));
  return changed;
}

function render(page: Page): string {
  return page.claims
    .map((claim) => `- ${literal(claim.text)} (${claim.sourceIds.map(literal).join(', ')})\n`)
    .join('');
}

// SQLite is authoritative. Without a path, rebuild the whole tree and clear what is not in it.
export function projectPages(db: DatabaseSync, dataDir: string, only?: string): void {
  const root = privateDir(join(dataDir, 'memory'));
  const pages = readPages(db);
  const core = pages.find((page) => page.path === indexPath);
  const rest = pages.filter((page) => page !== core);
  const wanted = new Set([indexPath, ...rest.map((page) => page.path)]);
  for (const folder of ['', ...folders]) {
    const dir = privateDir(join(root, folder));
    for (const entry of readdirSync(dir, { withFileTypes: true }))
      if (!entry.isDirectory() && !wanted.has(join(folder, entry.name)))
        rmSync(join(dir, entry.name));
  }
  for (const page of rest)
    if (!only || only === page.path)
      writePrivate(root, page.path, `# ${page.path}\n\n${render(page)}`);
  const lines = rest.map(
    (page) => `- [${page.path}](${page.path}) ${literal(page.about || '?')}\n`,
  );
  writePrivate(
    root,
    indexPath,
    `# Memory\n\n${core ? render(core) : ''}\n## Pages\n\n${lines.join('')}`,
  );
}

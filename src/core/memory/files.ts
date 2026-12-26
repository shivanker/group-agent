import { chmodSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function privateDir(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!lstatSync(path).isDirectory()) throw new Error('Invalid notes directory');
  chmodSync(path, 0o700);
  return path;
}

/** Replaces one generated file. A reader sees the old text or the new one, never a part. */
export function writePrivate(dir: string, name: string, body: string): void {
  const file = join(dir, name);
  const temp = file + '.tmp';
  rmSync(temp, { force: true });
  writeFileSync(temp, body, { mode: 0o600, flag: 'wx', flush: true });
  renameSync(temp, file);
}

/** Formats untrusted text as literal Markdown, including links and HTML. */
export function literal(text: string): string {
  let length = 1;
  for (const [run] of text.matchAll(/`+/g)) length = Math.max(length, run.length + 1);
  const ticks = '`'.repeat(length);
  const pad = length === 1 ? '' : ' ';
  return ticks + pad + text.replace(/\s+/gu, ' ') + pad + ticks;
}

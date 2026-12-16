import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { validOffset } from '../core/backfill.ts';
import { endpoint, group, run } from './common.ts';
import { importText, type MediaSource } from './import.ts';

function options() {
  const { values } = parseArgs({
    options: {
      commit: { type: 'boolean' },
      'include-overlaps': { type: 'boolean' },
      'month-first': { type: 'boolean' },
      'offset-minutes': { type: 'string', default: '0' },
      media: { type: 'string' },
      names: { type: 'boolean' },
    },
  });
  if (values.media !== undefined && !lstatSync(values.media).isDirectory()) throw new Error();
  const offset = values['offset-minutes'];
  if (!/^[+-]?\d+$/.test(offset) || !validOffset(Number(offset))) throw new Error();
  return {
    offsetMinutes: Number(offset),
    dayFirst: !values['month-first'],
    includeOverlaps: !!values['include-overlaps'],
    commit: !!values.commit,
    names: !!values.names,
    files: values.media === undefined ? undefined : mediaFiles(values.media),
  };
}

// Only regular files directly inside the export folder, by the exact name the export gives.
function mediaFiles(dir: string): MediaSource {
  function path(name: string) {
    if (!name || name === '.' || name === '..' || /[/\\\0]/.test(name)) return;
    const file = join(dir, name);
    return lstatSync(file, { throwIfNoEntry: false })?.isFile() ? file : undefined;
  }
  return {
    size: (name) => {
      const file = path(name);
      return file ? lstatSync(file).size : undefined;
    },
    read: (name) => readFileSync(path(name)!),
  };
}

async function readExport() {
  let length = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > 32 * 1024 * 1024) throw new Error();
    chunks.push(chunk);
  }
  const text = new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks));
  if (!text.trim() || text.includes('\0') || text.startsWith('PK\x03\x04')) throw new Error();
  return text;
}

run(async () => {
  // Argument parser exceptions can contain a path or a piece of an export.
  let settings, text;
  try {
    settings = options();
  } catch {
    console.error(
      'Expected [--month-first] [--offset-minutes=N] [--commit] [--include-overlaps] [--names] [--media=FOLDER]. N must be an integer from -720 to 840.',
    );
    process.exitCode = 2;
    return;
  }
  try {
    text = await readExport();
  } catch {
    console.error(
      'Provide a nonempty UTF-8 text export of up to 32 MiB on standard input. Extract ZIP archives first.',
    );
    process.exitCode = 2;
    return;
  }
  const report = await importText(text, {
    ...settings,
    groupId: group,
    gate: endpoint('gate-adapter', 'import'),
    core: endpoint('core', 'import'),
  });
  console.log(JSON.stringify(report, null, 2));
});

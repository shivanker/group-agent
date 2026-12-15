import { z } from 'zod';
import { parseExport, type ExportOptions } from '../core/backfill.ts';
import type { ChatEvent } from '../shared/event.ts';
import { postFromEvent } from '../shared/provenance.ts';
import { callLocal, type Endpoint } from '../shared/rpc.ts';

function* chunks(events: ChatEvent[]) {
  let pending: ChatEvent[] = [];
  let size = 0;
  for (const event of events) {
    const bytes = Buffer.byteLength(JSON.stringify(event)) + 1;
    if (pending.length === 100 || size + bytes > 1024 * 1024) {
      yield pending;
      pending = [];
      size = 0;
    }
    pending.push(event);
    size += bytes;
  }
  if (pending.length) yield pending;
}

export async function importText(
  text: string,
  options: ExportOptions & {
    commit: boolean;
    includeOverlaps: boolean;
    core: Endpoint;
    gate: Endpoint;
  },
) {
  const parsed = parseExport(text, options);
  const summary = {
    mode: options.commit ? 'import' : 'preview',
    parsed: parsed.events.length,
    skipped: parsed.skipped,
    duplicates: 0,
    possibleOverlaps: 0,
    selected: 0,
    warnings: parsed.warnings,
  };
  const { includeOverlaps, commit } = options;
  for (const events of chunks(parsed.events)) {
    const inspect = async (items: ChatEvent[], write: boolean) =>
      z
        .array(z.enum(['new', 'overlap', 'duplicate']))
        .length(items.length)
        .parse(
          await callLocal(options.core, '/v1/import', {
            events: items,
            // The selection is frozen at preview time for this batch. An
            // unrelated live arrival cannot orphan an already posted grant.
            includeOverlaps: write || includeOverlaps,
            commit: write,
          }),
        );
    const statuses = await inspect(events, false);
    const selected: ChatEvent[] = [];
    for (const [i, status] of statuses.entries()) {
      if (status === 'duplicate') {
        summary.duplicates++;
        continue;
      }
      if (status === 'overlap') {
        summary.possibleOverlaps++;
        if (!includeOverlaps) continue;
      }
      selected.push(events[i]!);
    }
    if (!commit || !selected.length) {
      summary.selected += selected.length;
      continue;
    }
    // Register before enqueueing, as with live delivery. The gate decides
    // whether history grants may be read, independently of the importer.
    for (const event of selected) {
      const post = postFromEvent(event);
      if (post.urls.length) await callLocal(options.gate, '/v1/import', post);
    }
    for (const result of await inspect(selected, true)) {
      if (result === 'duplicate') summary.duplicates++;
      else summary.selected++;
    }
  }
  return summary;
}

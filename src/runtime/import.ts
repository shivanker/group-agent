import { z } from 'zod';
import { maxImportMedia, parseExport, type ExportOptions } from '../core/backfill.ts';
import type { Attachment, ChatEvent } from '../shared/event.ts';
import { postFromEvent } from '../shared/provenance.ts';
import { callLocal, type Endpoint } from '../shared/rpc.ts';

/** The files exported with a chat. Names come from the export text and are untrusted. */
export type MediaSource = {
  /** Size in bytes of a regular file with exactly this name, or undefined. */
  size(name: string): number | undefined;
  read(name: string): Buffer;
};

const types: Record<string, [Attachment['kind'], string]> = {
  jpg: ['image', 'image/jpeg'],
  jpeg: ['image', 'image/jpeg'],
  png: ['image', 'image/png'],
  webp: ['image', 'image/webp'],
  gif: ['image', 'image/gif'],
  opus: ['audio', 'audio/ogg'],
  ogg: ['audio', 'audio/ogg'],
  m4a: ['audio', 'audio/mp4'],
  mp3: ['audio', 'audio/mpeg'],
  aac: ['audio', 'audio/aac'],
  wav: ['audio', 'audio/wav'],
  amr: ['audio', 'audio/amr'],
  mp4: ['video', 'video/mp4'],
  mov: ['video', 'video/quicktime'],
  '3gp': ['video', 'video/3gpp'],
  pdf: ['pdf', 'application/pdf'],
};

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
    /** Attach the export's audio, images, videos and PDFs. Without it only text is imported. */
    files?: MediaSource;
    /** Keep the display names the export shows for senders. */
    names?: boolean;
  },
) {
  const { includeOverlaps, commit, files } = options;
  const parsed = parseExport(text, { ...options, media: !!files });
  const sources = new Map<string, string>();
  const events: ChatEvent[] = [];
  let skipped = parsed.skipped;
  let unusable = 0;
  for (const event of parsed.events) {
    for (const name of (files && parsed.files.get(event.eventId)) || []) {
      const type = types[name.slice(name.lastIndexOf('.') + 1).toLowerCase()];
      const size = type && files!.size(name);
      if (!type || !size || size > maxImportMedia || event.attachments.length === 16) {
        unusable++;
        continue;
      }
      const handle = event.messageId + '-' + event.attachments.length;
      sources.set(handle, name);
      event.attachments.push({ handle, kind: type[0], mime: type[1] });
    }
    if (!event.text && !event.attachments.length) {
      skipped++;
      continue;
    }
    const name = options.names && parsed.names.get(event.senderId);
    // A contact that is not saved shows as a phone number. That is not a name to keep.
    if (name && name.length <= 80 && name.replace(/\D/g, '').length < 7) event.senderName = name;
    events.push(event);
  }
  // Two people can send the same short text in one minute. Such a message names nobody.
  const sameText = new Map<string, ChatEvent[]>();
  for (const event of events) {
    const key = event.text.trim();
    sameText.set(key, [...(sameText.get(key) ?? []), event]);
  }
  const oneSender = (event: ChatEvent) =>
    sameText
      .get(event.text.trim())!
      .every(
        (other) =>
          other.senderId === event.senderId || Math.abs(other.timestamp - event.timestamp) > 60_000,
      );
  const summary = {
    mode: commit ? 'import' : 'preview',
    parsed: events.length,
    skipped,
    duplicates: 0,
    possibleOverlaps: 0,
    selected: 0,
    media: 0,
    namesLinked: 0,
    warnings: [
      ...parsed.warnings,
      ...(unusable
        ? [`${unusable} media files were missing, of an unsupported type or too large`]
        : []),
    ],
  };
  for (const batch of chunks(events)) {
    const inspect = async (items: ChatEvent[], write: boolean) =>
      z
        .array(z.enum(['new', 'overlap', 'duplicate']))
        .length(items.length)
        .parse(
          await callLocal(
            options.core,
            '/v1/import',
            {
              events: items,
              // The selection is frozen at preview time for this batch. An
              // unrelated live arrival cannot orphan an already posted grant.
              includeOverlaps: write || includeOverlaps,
              commit: write,
            },
            // A commit can wait on credential checks for the whole batch.
            { timeoutMs: 600_000 },
          ),
        );
    const statuses = await inspect(batch, false);
    const selected: ChatEvent[] = [];
    const links: { timestamp: number; text: string; name: string }[] = [];
    for (const [i, status] of statuses.entries()) {
      const event = batch[i]!;
      if (status === 'duplicate') {
        summary.duplicates++;
        continue;
      }
      if (status === 'overlap') {
        summary.possibleOverlaps++;
        const { timestamp, text, senderName: name } = event;
        if (name && oneSender(event)) links.push({ timestamp, text, name });
        if (!includeOverlaps) continue;
      }
      selected.push(event);
    }
    if (!commit) {
      summary.selected += selected.length;
      summary.media += selected.reduce((count, event) => count + event.attachments.length, 0);
      continue;
    }
    // A message that is also in live history shows which live sender has which name.
    if (links.length) {
      const result = await callLocal(options.core, '/v1/import-names', { links });
      summary.namesLinked += z.object({ linked: z.number() }).parse(result).linked;
    }
    if (!selected.length) continue;
    // Register before enqueueing, as with live delivery. The gate decides
    // whether history grants may be read, independently of the importer.
    for (const event of selected) {
      for (const { handle } of event.attachments)
        await callLocal(
          options.core,
          '/v1/import-media',
          { handle, data: files!.read(sources.get(handle)!).toString('base64') },
          { timeoutMs: 300_000 },
        );
      const post = postFromEvent(event);
      if (post.urls.length) await callLocal(options.gate, '/v1/import', post);
    }
    for (const [i, result] of (await inspect(selected, true)).entries()) {
      if (result === 'duplicate') summary.duplicates++;
      else {
        summary.selected++;
        summary.media += selected[i]!.attachments.length;
      }
    }
  }
  return summary;
}

import { randomBytes } from 'node:crypto';
import { draft, type DraftTrace } from '../core/answer.ts';
import { clip, visibleText } from '../core/evidence.ts';
import { enrichAttachment, MediaError } from '../core/media/index.ts';
import type { Job, Passage } from '../core/memory/index.ts';
import type { MemoryReader } from '../core/memory/reader.ts';
import type { Attachment } from '../shared/event.ts';
import type { Gateway } from '../shared/gateway.ts';
import type { ModelClient, Role } from '../shared/models.ts';
import { nativeVideoLimit, type Presets } from '../shared/presets.ts';
import { simulation } from './demo.ts';

export type Options = {
  group: string;
  reader: MemoryReader;
  viewerPort: number;
  live?: {
    intakeCount?: number;
    key: string;
    presets: Presets;
    models: (trace: string) => ModelClient;
  };
};

export class InvalidInput extends Error {}

export function attachment(file: File): Attachment {
  const extension = file.name.split('.').pop()?.toLowerCase();
  const mime = file.type || 'application/octet-stream';
  const kind = /^image\/(jpeg|png|gif|webp)$/.test(mime)
    ? 'image'
    : /^video\/(mp4|webm|quicktime|3gpp)$/.test(mime)
      ? 'video'
      : /^audio\/(ogg|opus|mpeg|mp4|x-m4a|wav|x-wav|webm|aac|flac|amr)$/.test(mime) ||
          (['application/octet-stream', 'application/ogg'].includes(mime) &&
            /^(opus|ogg|amr)$/.test(extension ?? ''))
        ? 'audio'
        : undefined;
  if (!file.size || !kind)
    throw new InvalidInput('Choose a supported, non-empty image, GIF, video or voice note.');
  return { kind, mime, handle: randomBytes(18).toString('hex') };
}

export function playground({ group, reader, viewerPort, live }: Options) {
  const presets = live?.presets;
  const models = (['smart', 'quick'] as const).map((id) => ({
    id,
    label: presets
      ? presets[id].provider + ' · ' + presets[id].id
      : id === 'smart'
        ? 'Sample · Summary'
        : 'Sample · Extract',
  }));
  const meta = {
    demo: !live,
    viewerPort,
    context: live?.intakeCount
      ? 'Intake snapshot · ' + live.intakeCount + ' recent messages'
      : 'Saved group history',
    models,
    media: presets
      ? [
          'Media · ' + models[1]!.label,
          presets.transcription ? 'Speech · OpenAI · ' + presets.transcription : 'Speech off',
          ...(presets.embedding ? ['Search · OpenAI · ' + presets.embedding] : []),
        ].join(' / ')
      : 'Simulated descriptions and transcripts',
  };
  // Opaque, process-local quote choices, bound to a specific revision.
  const quotes = new Map<string, { id: string; revision: string }>();
  function messages(query: string) {
    const matches = query ? reader.search(query, undefined, 40, false) : reader.recent(40);
    return matches.map(({ event }) => {
      const key = randomBytes(16).toString('hex');
      if (quotes.size >= 2000) quotes.delete(quotes.keys().next().value!);
      quotes.set(key, { id: event.messageId, revision: event.eventId });
      return {
        key,
        time: new Date(event.timestamp).toISOString(),
        text: clip(visibleText(event.text), 500) || event.attachments[0]?.kind || 'Message',
      };
    });
  }

  async function run(
    question: string,
    model: Role,
    quote: string | undefined,
    files: File[],
    signal: AbortSignal,
  ) {
    const selected = quote && quotes.get(quote);
    if (quote && (!selected || reader.get(selected.id)?.event.eventId !== selected.revision))
      throw new InvalidInput('This quote is no longer available. Select it again.');
    const trace: DraftTrace = { messages: [], calls: [], citations: [] };
    const client = live ? live.models(randomBytes(16).toString('hex')) : simulation;
    const call = (name: string, detail: string) => {
      signal.throwIfAborted();
      trace.calls.push({ name, detail });
    };
    const gate: Gateway = {
      async complete(request) {
        const role = request.role === 'smart' ? model : 'quick';
        call(
          request.role === 'smart' ? 'Answer' : 'Describe media',
          models.find((m) => m.id === role)!.label,
        );
        return client.complete({ ...request, role });
      },
      async transcribe(data, mime) {
        call('Transcribe', presets?.transcription ?? 'Simulated speech');
        return client.transcribe(data, mime);
      },
      async embed(text) {
        call('Embed query', presets!.embedding!);
        return client.embed(text);
      },
      async read() {
        throw new Error('Disabled');
      },
      async search() {
        throw new Error('Disabled');
      },
    };
    const features = {
      pages: false,
      webSearch: false,
      embeddings: !!presets?.embedding,
      transcription: presets?.transcription !== null,
      nativeVideoMaxBytes: presets ? nativeVideoLimit(presets) : 0,
    };
    const id = randomBytes(16).toString('hex');
    const job: Job = {
      kind: 'reply',
      id: 0,
      attempts: 1,
      generation: 0,
      event: {
        eventId: id,
        messageId: id,
        groupId: group,
        senderId: 'preview',
        kind: 'message',
        origin: 'live',
        text: question,
        mentions: ['agent'],
        mentionsSelf: true,
        forwarded: false,
        fromMe: false,
        timestamp: Date.now(),
        quotedId: selected ? selected.id : undefined,
        attachments: files.map(attachment),
      },
    };
    const current: Passage = { event: job.event, derived: [], failed: 0, pending: 0 };
    for (const [index, file] of files.entries()) {
      signal.throwIfAborted();
      try {
        current.derived.push(
          await enrichAttachment(
            job.event.attachments[index]!,
            Buffer.from(await file.arrayBuffer()),
            gate,
            features.nativeVideoMaxBytes,
            features.transcription,
          ),
        );
      } catch (error) {
        if (error instanceof MediaError)
          throw new InvalidInput('Attachment ' + (index + 1) + ' · ' + error.message);
        throw error;
      }
    }
    // A virtual passage with no transport handle. This path cannot ingest, claim,
    // update notes, enqueue enrichment or deliver a reply.
    const result = await draft(
      {
        get: (key) => (key === id ? current : reader.get(key)),
        recent: (limit) => [current, ...reader.recent(limit - 1)],
        search: (...args) => reader.search(...args),
        notes: () => reader.notes(),
        current: () => !signal.aborted,
        observe: () => {},
      },
      job,
      gate,
      features,
      trace,
    );
    const suffix = '\n\n' + trace.citations.join('\n');
    const answer =
      trace.citations.length && result.endsWith(suffix) ? result.slice(0, -suffix.length) : result;
    return {
      answer,
      ...trace,
      media: current.derived,
      cost: live ? 'Unavailable' : '$0.00 · Offline',
    };
  }
  return { meta, messages, run };
}

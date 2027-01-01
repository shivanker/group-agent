import { z } from 'zod';
import { callTimeoutMs, maxCallTimeoutMs } from '../shared/gateway.ts';
import type { Completion, ModelClient, ModelFile, Transcript } from '../shared/models.ts';
import {
  costOf,
  nativeVideoLimit,
  type Model,
  type Presets,
  type Tokens,
} from '../shared/presets.ts';
import { Audit, Denied } from './audit.ts';
import { send, type Transport } from './network.ts';
import type { Sources } from './sources.ts';

type Config = {
  audit: Audit;
  presets: Presets;
  keys: Partial<Record<Model['provider'], string>>;
  /** What the smart model may cost in 24 hours, and the ledger that counts it. Absent for no cap. */
  budget?: { usd: number; sources: Sources };
  transport?: Transport;
};
// Reasoning counts too. A reply that is still being written at the timeout is lost either way.
const maxOutput = 32_000;
// GPT-5.6 and later cache a prompt up to the marks in it, and charge more for what they write
// there. Any other model could refuse a mark. See docs/models.md.
const marksCache = new Set([
  'gpt-6.3-astra',
  'gpt-6.2-astra',
  'gpt-6.2-sol',
  'gpt-6.1-sol',
  'gpt-6.1-terra',
  'gpt-6-astra',
  'gpt-6-sol',
  'gpt-6-luna',
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-5.6-luna',
]);
type Operation = 'complete' | 'transcribe' | 'embed' | 'upload' | 'remove';
type RequestBody = { type: string; body: Buffer };
const json = (value: unknown): RequestBody => ({
  type: 'application/json',
  body: Buffer.from(JSON.stringify(value)),
});
const transcript = z.object({
  text: z.string(),
  segments: z.array(z.object({ text: z.string(), start: z.number(), end: z.number() })).optional(),
});

async function multipart(
  file: ModelFile,
  name: string,
  fields: Record<string, string>,
): Promise<RequestBody> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  form.append('file', new Blob([new Uint8Array(file.data)], { type: file.mime }), name);
  // Serialize locally, then send the bytes through the pinned transport.
  const encoded = new Response(form);
  return {
    type: encoded.headers.get('content-type')!,
    body: Buffer.from(await encoded.arrayBuffer()),
  };
}

function blocks(file: ModelFile, vendor: Model['provider']) {
  const pdf = file.mime === 'application/pdf';
  if (!pdf && !['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(file.mime))
    throw new Denied('unsupported input');
  const data = file.data.toString('base64');
  if (vendor === 'anthropic')
    return {
      type: pdf ? 'document' : 'image',
      source: { type: 'base64', media_type: file.mime, data },
    };
  const source = `data:${file.mime};base64,${data}`;
  return pdf
    ? { type: 'input_file', filename: 'document.pdf', file_data: source }
    : { type: 'input_image', image_url: source };
}

// The pieces of a prompt between its cuts. Joined, they are the prompt.
function pieces(prompt: string, cuts: number[]) {
  const starts = [0, ...cuts];
  const ends = [...cuts, prompt.length];
  if (cuts.length && ends.some((end, i) => end <= starts[i]!))
    throw new Denied('invalid operation');
  return ends.map((end, i) => prompt.slice(starts[i], end));
}

const count = z
  .number()
  .nullish()
  .transform((n) => n ?? 0);
const claudeUsage = z.object({
  usage: z.object({
    input_tokens: z.number(),
    cache_read_input_tokens: count,
    cache_creation_input_tokens: count,
    output_tokens: z.number(),
  }),
});
const openaiUsage = z.object({
  usage: z.object({
    input_tokens: z.number(),
    input_tokens_details: z.object({ cached_tokens: count, cache_write_tokens: count }).nullish(),
    output_tokens: z.number(),
  }),
});
// Claude reports cached input apart from the rest. OpenAI includes it in the input total.
function tokens(raw: unknown, vendor: Model['provider']): Tokens | undefined {
  if (vendor === 'anthropic') {
    const usage = claudeUsage.safeParse(raw).data?.usage;
    return (
      usage && {
        input: usage.input_tokens,
        read: usage.cache_read_input_tokens,
        write: usage.cache_creation_input_tokens,
        output: usage.output_tokens,
      }
    );
  }
  const usage = openaiUsage.safeParse(raw).data?.usage;
  if (!usage) return;
  const read = usage.input_tokens_details?.cached_tokens ?? 0;
  const write = usage.input_tokens_details?.cache_write_tokens ?? 0;
  return { input: usage.input_tokens - read - write, read, write, output: usage.output_tokens };
}

const part = z.object({ type: z.string(), text: z.string().optional() });
const messages = z.object({ content: z.array(part), stop_reason: z.string().nullish() });
const responses = z.object({
  status: z.string(),
  output: z.array(z.object({ type: z.string(), content: z.array(part).optional() })),
});
function answer(raw: unknown, vendor: Model['provider']): string {
  let text: string;
  if (vendor === 'anthropic') {
    const reply = messages.parse(raw);
    if (reply.stop_reason && reply.stop_reason !== 'end_turn')
      throw new Error('Incomplete message');
    text = reply.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n');
  } else {
    const reply = responses.parse(raw);
    if (reply.status !== 'completed') throw new Error('Incomplete response');
    text = reply.output
      .filter((item) => item.type === 'message')
      .flatMap((item) => item.content ?? [])
      .filter((block) => block.type === 'output_text')
      .map((block) => block.text)
      .join('\n');
  }
  if (!text.trim()) throw new Error('Empty completion');
  return text.trim();
}

export function validateKeys(presets: Presets, keys: Config['keys']) {
  const required = new Set([presets.smart.provider, presets.quick.provider]);
  if (presets.transcription || presets.embedding) required.add('openai');
  for (const name of required) if (!keys[name]?.trim()) throw new Error('Missing key for ' + name);
}

// No caller-controlled endpoint, request headers, provider body or tools. Only
// the configured video path can attach a server tool, scoped to one upload.
export function providers(config: Config, trace: string): ModelClient {
  const { presets, keys, audit, budget, transport = send } = config;
  async function api<T>(
    model: Model,
    operation: Operation,
    path: string,
    body: RequestBody | undefined,
    decode: (raw: unknown) => T,
    timeoutMs?: number,
  ) {
    const vendor = model.provider;
    const url = new URL(
      'https://api.' + (vendor === 'anthropic' ? 'anthropic.com' : 'openai.com') + '/v1/' + path,
    );
    const method = operation === 'remove' ? 'DELETE' : 'POST';
    return audit.track(
      { trace, operation, provider: vendor, model: model.id, method, url },
      async (progress) => {
        const key = keys[vendor];
        if (!key) throw new Denied('provider disabled');
        const headers: Record<string, string> =
          vendor === 'anthropic'
            ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
            : { authorization: 'Bearer ' + key };
        if (body) headers['content-type'] = body.type;
        const result = await transport(
          { url, method, headers, body: body?.body, timeoutMs },
          progress,
        );
        if (result.status < 200 || result.status >= 300) throw new Error('Provider request failed');
        return decode(JSON.parse(result.body.toString('utf8')));
      },
    );
  }

  async function complete({
    role,
    prompt,
    system,
    files = [],
    cuts = [],
    timeoutMs = callTimeoutMs,
  }: Completion) {
    const model = presets[role];
    const vendor = model.provider;
    const isOpenAI = vendor === 'openai';
    const text = (value: string) => ({ type: isOpenAI ? 'input_text' : 'text', text: value });
    const split = pieces(prompt, cuts);
    const counted = role === 'smart' ? budget : undefined;
    if (counted && counted.sources.spent() >= counted.usd) throw new Denied('daily budget used up');
    const video = files.find((file) => file.mime.startsWith('video/'));
    const content: unknown[] = [];
    let uploaded: string | undefined;
    if (video) {
      if (
        role !== 'quick' ||
        files.length !== 1 ||
        !nativeVideoLimit(presets) ||
        video.data.length > nativeVideoLimit(presets)
      )
        throw new Denied('unsupported input');
      const name =
        video.mime === 'video/webm'
          ? 'media.webm'
          : video.mime === 'video/quicktime'
            ? 'media.mov'
            : video.mime === 'video/3gpp'
              ? 'media.3gp'
              : 'media.mp4';
      uploaded = await api(
        model,
        'upload',
        'files',
        await multipart(video, name, {
          purpose: 'user_data',
          'expires_after[anchor]': 'created_at',
          'expires_after[seconds]': '3600',
        }),
        (raw) => z.object({ id: z.string().regex(/^file-[A-Za-z0-9_-]{1,192}$/) }).parse(raw).id,
        callTimeoutMs,
      );
      content.push({ type: 'input_video_reference', execution: 'server', file_id: uploaded });
    }
    try {
      for (const file of files) {
        if (file === video) continue;
        if (file.label) content.push(text(file.label));
        content.push(blocks(file, vendor));
      }
      // The video tool reads in steps and may use the cache in between, so leave that to OpenAI.
      const marks = !isOpenAI || (marksCache.has(model.id) && !uploaded);
      const mark = isOpenAI
        ? { prompt_cache_breakpoint: { mode: 'explicit' } }
        : { cache_control: { type: 'ephemeral' } };
      const parts = marks ? split : [prompt];
      // Both providers write at most four marks. OpenAI looks for earlier text only at a mark,
      // so use them all. Claude looks back from one over 20 blocks, and the system prompt has one.
      const first = parts.length - 1 - (isOpenAI ? 4 : 2);
      parts.forEach((piece, i) =>
        content.push({ ...text(piece), ...(i >= first && i < parts.length - 1 && mark) }),
      );
      const input = [{ role: 'user', content }];
      const payload = isOpenAI
        ? {
            model: model.id,
            store: false,
            instructions: system,
            input,
            max_output_tokens: maxOutput,
            // Without a mark this writes nothing to the cache, which no later call would read.
            ...(marks && { prompt_cache_options: { mode: 'explicit' } }),
            ...(uploaded ? { tools: [{ type: 'video_read', execution: 'server' }] } : {}),
          }
        : {
            model: model.id,
            system: cuts.length ? [{ ...text(system), ...mark }] : system,
            messages: input,
            max_tokens: maxOutput,
            ...(model.effort && { output_config: { effort: model.effort } }),
          };
      return await api(
        model,
        'complete',
        isOpenAI ? 'responses' : 'messages',
        json(payload),
        (raw) => {
          // An incomplete reply is billed too, so count it before it is rejected.
          const used = counted && tokens(raw, vendor);
          if (used) counted.sources.spend(costOf(model.id, used));
          return answer(raw, vendor);
        },
        timeoutMs,
      );
    } finally {
      // A cleanup failure is audited. Do not repeat an otherwise successful
      // paid operation. The upload also carries an expiry in case of a crash.
      if (uploaded)
        await api(model, 'remove', 'files/' + uploaded, undefined, (raw) =>
          z.object({ deleted: z.literal(true) }).parse(raw),
        ).catch(() => {});
    }
  }

  async function transcribe(data: Buffer, mime: string): Promise<Transcript> {
    const id = presets.transcription;
    if (!id) throw new Denied('provider disabled');
    if (mime !== 'audio/mpeg' || data.length > 25_000_000) throw new Denied('unsupported input');
    const fields: Record<string, string> = { model: id };
    if (id === 'whisper-1') {
      fields.response_format = 'verbose_json';
      fields['timestamp_granularities[]'] = 'segment';
    }
    return api(
      { provider: 'openai', id },
      'transcribe',
      'audio/transcriptions',
      await multipart({ mime, data }, 'audio.mp3', fields),
      (raw) => transcript.parse(raw),
      // A recording can be an hour long, and nobody waits for it.
      maxCallTimeoutMs,
    );
  }

  async function embed(input: string) {
    const id = presets.embedding;
    if (!id) throw new Denied('provider disabled');
    return api(
      { provider: 'openai', id },
      'embed',
      'embeddings',
      json({ model: id, input, encoding_format: 'float' }),
      (raw) =>
        z
          .object({
            data: z.array(z.object({ embedding: z.array(z.number()).min(1).max(8192) })).length(1),
          })
          .parse(raw).data[0]!.embedding,
    );
  }
  return { complete, transcribe, embed };
}

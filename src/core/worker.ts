import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Adapter } from '../shared/adapter.ts';
import { isDirectTag } from '../shared/event.ts';
import type { Gateway } from '../shared/gateway.ts';
import { RpcError } from '../shared/rpc.ts';
import {
  answer,
  readInIsolation,
  unfinished,
  wantsReply,
  type Features,
  type Reply,
} from './answer.ts';
import { consolidate } from './consolidate.ts';
import { visibleText } from './evidence.ts';
import { enrichAttachment, MediaError } from './media/index.ts';
import type { Spool } from './media/spool.ts';
import type { Job, Memory } from './memory/index.ts';
import { maxAttempts } from './memory/store.ts';
import { screen } from './redact.ts';

export type { Adapter };
function retryable(error: unknown) {
  return !(error instanceof MediaError) && !(error instanceof RpcError && error.status < 500);
}
export type WorkerOptions = {
  memory: Memory;
  features: Features;
  gate: (trace: string) => Gateway;
  adapter: Adapter;
  /** Media uploaded with a chat export. Live media comes from the adapter. */
  spool?: Spool;
};
// A scheduled run has its own trace, apart from the request and from every other run.
export function traceFor(job: Job) {
  const run = job.kind === 'scheduled' ? '/run/' + job.id : '';
  return createHash('sha256')
    .update(job.event.eventId + run)
    .digest('hex')
    .slice(0, 32);
}

async function work(options: WorkerOptions, job: Job, trace: string): Promise<Reply | void> {
  const { memory, features, adapter, spool } = options;
  const gate = options.gate(trace);
  switch (job.kind) {
    case 'attachment': {
      const attachment = job.attachment!;
      if (attachment.kind === 'audio' && features.transcription === false)
        throw new MediaError('unsupported', 'Audio transcription disabled');
      const imported = job.event.origin === 'import';
      if (imported && !spool) throw new MediaError('missing', 'media is not available');
      const bytes = imported
        ? spool!.read(attachment.handle)
        : await adapter.media(attachment.handle);
      if (!memory.current(job)) return;
      const result = await enrichAttachment(
        attachment,
        bytes,
        gate,
        features.nativeVideoMaxBytes,
        features.transcription,
      );
      // A transcript or a description can repeat a credential that was spoken or shown.
      const text = await screen(result.text, gate);
      if (!memory.current(job)) return;
      memory.enrich(job, text, result.path);
      if (imported) spool!.remove(attachment.handle);
      return;
    }
    case 'links': {
      const summary = await readInIsolation(gate, job.url!);
      memory.enrich(job, await screen(summary, gate), 'page');
      return;
    }
    case 'embed': {
      const item = memory.get(job.event.messageId)!;
      const text = visibleText(
        [item.event.text, ...item.derived.map((part) => part.text)].join('\n'),
      ).trim();
      // Byte bound also limits tokens for languages with dense encodings.
      if (text)
        memory.setEmbedding(job, await gate.embed(Buffer.from(text).subarray(0, 8000).toString()));
      return;
    }
    case 'consolidate':
      return consolidate(memory, job, gate);
    case 'reply': {
      await adapter.prepareReply?.(job.event.replyHandle!);
      if (!memory.current(job)) return;
      // A tag always gets an answer. For an untagged reply to the agent's own message, the
      // quick model first decides whether one is wanted.
      let wanted = isDirectTag(job.event);
      let reply: Reply;
      try {
        wanted ||= await wantsReply(memory, job, gate);
        if (!wanted) return;
        reply = await answer(memory, job, gate, features);
      } catch (error) {
        // Nobody asked by name, so a decision that cannot be made stays silent.
        if (!wanted || (retryable(error) && job.attempts < maxAttempts)) throw error;
        reply = { text: 'I couldn’t reach a reliable answer. Please try again later.' };
      }
      // Never send an answer prepared against a stale revision. The adapter
      // also rechecks and durably spends the handle before submitting to chat.
      if (!memory.current(job)) return;
      await adapter.reply(job.event.replyHandle!, reply.text, trace);
      return reply;
    }
    case 'scheduled': {
      const run = job.schedule;
      // Switched off since this run was queued. It counts as done and posts nothing.
      if (!run || !features.schedules || !adapter.post) return;
      let reply: Reply;
      try {
        reply = await answer(memory, job, gate, features);
      } catch (error) {
        if (retryable(error) && job.attempts < maxAttempts) throw error;
        reply = unfinished(run);
      }
      if (!memory.current(job)) return;
      // The adapter accepts a trace once, so a retry after an unknown outcome cannot post again.
      if (reply.text) await adapter.post(reply.text, trace, job.event.messageId);
      return reply;
    }
  }
}

export async function runNext(
  options: WorkerOptions,
  lane: 'all' | 'reply' | 'background' = 'all',
) {
  const { memory } = options;
  const job = memory.claim(lane);
  if (!job) return false;
  const trace = traceFor(job);
  try {
    memory.finish(job, (await work(options, job, trace)) ?? undefined);
  } catch (error) {
    if (!memory.current(job)) return true;
    const reason =
      error instanceof MediaError
        ? error.code
        : error instanceof RpcError
          ? 'rpc_' + error.status
          : 'processing_failed';
    memory.fail(job, reason, retryable(error));
    console.warn('Job failed', { trace, kind: job.kind, attempt: job.attempts, reason });
  }
  return true;
}

// A long clip or a slow page must not block a tagged question. One consumer
// for each lane bounds concurrency, including when importing a large export.
export async function runWorkers(options: WorkerOptions, signal: AbortSignal) {
  async function run(lane: 'reply' | 'background') {
    while (!signal.aborted) {
      if (!(await runNext(options, lane))) await delay(500);
    }
  }
  // Planned tasks become background jobs when their minute comes.
  async function clock() {
    while (!signal.aborted) {
      try {
        options.memory.due();
      } catch {
        console.warn('Could not queue planned tasks');
      }
      await delay(5000, undefined, { signal }).catch(() => {});
    }
  }
  await Promise.all([
    run('reply'),
    run('background'),
    ...(options.features.schedules ? [clock()] : []),
  ]);
}

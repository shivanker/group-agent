import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Adapter } from '../shared/adapter.ts';
import { isDirectTag } from '../shared/event.ts';
import type { Gateway } from '../shared/gateway.ts';
import { RpcError } from '../shared/rpc.ts';
import {
  answer,
  readInIsolation,
  requested,
  unfinished,
  wantsReply,
  type Features,
  type Reply,
} from './answer.ts';
import { checkCalls, isAgent } from './api.ts';
import { Clock } from './clock.ts';
import { consolidate } from './consolidate.ts';
import { organize } from './organize.ts';
import { visibleText } from './evidence.ts';
import { enrichAttachment, MediaError } from './media/index.ts';
import type { Spool } from './media/spool.ts';
import { retryDelay, type ApiCall, type Job, type Lane, type Memory } from './memory/index.ts';
import { maxAttempts } from './memory/store.ts';
import { screen } from './redact.ts';

export type { Adapter };
function retryable(error: unknown) {
  return !(error instanceof MediaError) && !(error instanceof RpcError && error.status < 500);
}
// The gate refuses a smart call like this once the operator's budget for the day is used up.
function overBudget(error: unknown) {
  return error instanceof RpcError && error.status === 429;
}
function reasonOf(error: unknown) {
  return error instanceof MediaError
    ? error.code
    : error instanceof RpcError
      ? 'rpc_' + error.status
      : 'processing_failed';
}
export type WorkerOptions = {
  memory: Memory;
  features: Features;
  gate: (trace: string) => Gateway;
  adapter: Adapter;
  /** Media uploaded with a chat export. Live media comes from the adapter. */
  spool?: Spool;
  /** The time by which an answer is late. Tests set their own. */
  now?: () => number;
};
const digest = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 32);
// A post that answers no tag has its own trace, apart from the request and from every other post.
export function traceFor(job: Job) {
  const post = job.kind === 'scheduled' || job.kind === 'outcome';
  return digest(job.event.eventId + (post ? '/run/' + job.id : ''));
}

/** What a member reads instead of an answer. */
function apology(error: unknown, late: boolean, calls: ApiCall[]): string {
  // A request that left is named with what is known of it, so nobody asks for it twice.
  const sent = calls.map(requested);
  if (overBudget(error))
    return [
      'The budget for answers is used up for now, so I can’t answer this. Please try again in a few hours.',
      ...sent,
    ].join('\n');
  if (sent.length)
    return [
      late ? 'Sorry, I ran out of time for this answer.' : 'I couldn’t finish my answer.',
      ...sent,
    ].join('\n');
  return late
    ? 'Sorry, I ran out of time for this answer. Please ask again, or ask for less at once.'
    : 'I couldn’t reach a reliable answer. Please try again later.';
}

async function work(options: WorkerOptions, job: Job, trace: string): Promise<Reply | void> {
  const { memory, features, adapter, spool } = options;
  const gate = options.gate(trace);
  const clock = new Clock(job.started, options.now);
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
      await consolidate(memory, job, gate);
      // Also when nothing new was found: a page can still wait for a new line.
      if (memory.current(job)) memory.queueOrganize(job);
      return;
    case 'memory':
      return organize(memory, job, gate);
    case 'reply': {
      try {
        await adapter.prepareReply?.(job.event.replyHandle!);
      } catch (error) {
        if (!(error instanceof RpcError && error.status === 503)) throw error;
        // While WhatsApp is away nothing can be sent, not even an apology. Waiting costs neither a
        // try nor time of the answer. Once the tag is too old, the adapter says so with a 410.
        memory.postpone(job, 'rpc_503', 15_000);
        return;
      }
      if (!memory.current(job)) return;
      // A tag always gets an answer. For an untagged reply to the agent's own message, the
      // quick model first decides whether one is wanted.
      let wanted = job.wanted || isDirectTag(job.event);
      let reply: Reply;
      try {
        if (!wanted) {
          wanted = await wantsReply(memory, job, gate, clock);
          // Someone who edited or deleted it meanwhile waits for nothing.
          if (!wanted || !memory.current(job)) return;
          memory.want(job);
          void adapter.react?.(job.event.replyHandle!, true);
        }
        reply = await answer(memory, job, gate, features, clock, { adapter, trace });
      } catch (error) {
        // Nobody asked by name, so a decision that cannot be made stays silent.
        if (!wanted) throw error;
        // Another try has to start before the time for this answer is over.
        const late = clock.left() <= retryDelay(job, reasonOf(error));
        if (retryable(error) && !late && job.attempts < maxAttempts) throw error;
        reply = { text: apology(error, late, memory.calls(job)) };
      }
      // Never send an answer prepared against a stale revision. The adapter
      // also rechecks and durably spends the handle before submitting to chat.
      if (!memory.current(job)) return;
      await adapter.reply(job.event.replyHandle!, reply.text, trace);
      return reply;
    }
    case 'outcome':
    case 'scheduled': {
      // Switched off since this was queued. It counts as done and posts nothing.
      const enabled =
        job.kind === 'outcome'
          ? job.apiCall && (isAgent(job.apiCall.request) ? features.agents : features.api)
          : job.schedule && features.schedules;
      if (!enabled || !adapter.post) return;
      let reply: Reply;
      try {
        reply = await answer(memory, job, gate, features, clock, { adapter, trace });
      } catch (error) {
        if (retryable(error) && job.attempts < maxAttempts) throw error;
        reply = unfinished(job);
      }
      if (!memory.current(job)) return;
      // The adapter accepts a trace once, so a retry after an unknown outcome cannot post again.
      if (reply.text)
        await adapter.post(reply.text, trace, job.event.messageId, job.kind === 'scheduled');
      return reply;
    }
  }
}

export async function runNext(options: WorkerOptions, lane: Lane = 'all') {
  const worked = await runJob(options, lane);
  // Also for a question that was edited or deleted while it waited.
  for (const handle of options.memory.unanswered()) void options.adapter.react?.(handle, false);
  return worked;
}

async function runJob(options: WorkerOptions, lane: Lane) {
  const { memory } = options;
  const job = memory.claim(lane, options.now?.());
  if (!job) return false;
  const trace = traceFor(job);
  try {
    memory.finish(job, (await work(options, job, trace)) ?? undefined);
  } catch (error) {
    if (!memory.current(job)) return true;
    const reason = reasonOf(error);
    if (overBudget(error) && (job.kind === 'consolidate' || job.kind === 'memory'))
      memory.postpone(job, reason, 3600_000);
    else memory.fail(job, reason, retryable(error));
    console.warn('Job failed', { trace, kind: job.kind, attempt: job.attempts, reason });
  }
  return true;
}

// A long clip or a slow page must not block a tagged question, nor a pass over
// the notes or memory pages a reminder. One consumer for each lane bounds concurrency, including when importing a large export.
export async function runWorkers(options: WorkerOptions, signal: AbortSignal) {
  async function run(lane: Lane) {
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
  // A waiting call is asked after again and again until it ends, also across a restart. On its own,
  // because tool-permit, or the adapter for another agent, holds each question. A stop does not
  // wait for an answer.
  const { adapter, features } = options;
  const agents =
    features.agents && adapter.agentCheck
      ? (call: ApiCall) => (agent: string, id: string) =>
          adapter.agentCheck!(agent, id, digest(call.eventId))
      : undefined;
  async function outcomes() {
    const stopped = new Promise((resolve) => signal.addEventListener('abort', resolve));
    while (!signal.aborted) {
      const check = checkCalls(
        options.memory,
        (call) => options.gate(digest(call.eventId)),
        signal,
        agents,
      ).catch(() => console.warn('Could not check API requests'));
      await Promise.race([check, stopped]);
      await delay(5000, undefined, { signal }).catch(() => {});
    }
  }
  await Promise.all([
    run('reply'),
    run('background'),
    run('memory'),
    ...(features.schedules ? [clock()] : []),
    ...(features.api || features.agents ? [outcomes()] : []),
  ]);
}

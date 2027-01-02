import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { eventSchema, isDirectChat, type ChatEvent } from '../../../src/shared/event.ts';
import { callLocal, RpcError, type Endpoint } from '../../../src/shared/rpc.ts';
import { user, type Incoming } from '../../../src/transport/queue.ts';

// A voice call with the person the router rang, as the router passes it on. Every finished line
// becomes a history message of the chat, and a question the call cannot answer by itself becomes
// an addressed message whose reply goes back to the call instead of to WhatsApp. IDs start with
// voice-, which no GOWA message may use (runtime.ts drops those).

/** Marks a message that was said on a call. */
export const isVoice = (messageId: string) => messageId.startsWith('voice-');

const callId = z.string().regex(/^c-[A-Za-z0-9_-]{8,64}$/);
// The router's limits. A blank line is skipped rather than refusing the whole batch.
const lineId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const person = z.string().regex(/^\d{6,15}@s\.whatsapp\.net$/);
const request = z.discriminatedUnion('op', [
  z.object({ op: z.literal('brief'), callId, reason: z.string().max(300).nullable() }),
  z.object({
    op: z.literal('turns'),
    callId,
    sender: person,
    turns: z
      .array(
        z.object({
          id: lineId,
          speaker: z.enum(['caller', 'agent']),
          text: z.string().max(2_000),
          at: z.number().nonnegative().transform(Math.round),
        }),
      )
      .max(20),
  }),
  z.object({
    op: z.literal('ask'),
    callId,
    sender: person,
    id: lineId,
    text: z.string().min(1).max(4_000),
    deadlineMs: z.number().int().min(5_000).max(60_000),
  }),
  z.object({ op: z.literal('ended'), callId }),
]);

type Answer = { answer: string } | { late: true };

export function voiceCalls(options: {
  groupId: string;
  self: string;
  mode: 'intake' | 'live';
  core: Endpoint;
  accept: (incoming: Incoming<never>) => boolean;
  wake: () => void;
}) {
  const { groupId, core, mode } = options;
  const self = user(options.self)!;
  const held = new Map<
    string,
    { promise: Promise<Answer>; resolve: (answer: Answer) => void; timer: NodeJS.Timeout }
  >();

  function settle(messageId: string, answer: Answer) {
    const ask = held.get(messageId);
    if (!ask) return false;
    held.delete(messageId);
    clearTimeout(ask.timer);
    ask.resolve(answer);
    return true;
  }

  function line(
    messageId: string,
    sender: string,
    fromMe: boolean,
    words: string,
    timestamp: number,
    ask: boolean,
  ): Incoming<never> {
    const senderId = fromMe ? self : sender;
    const event: ChatEvent = eventSchema.parse({
      eventId: createHash('sha256')
        .update(JSON.stringify([groupId, messageId, 'message']))
        .digest('hex'),
      groupId,
      messageId,
      senderId,
      timestamp,
      kind: 'message',
      origin: ask ? 'live' : 'history',
      fromMe,
      forwarded: false,
      text: words,
      mentions: ask ? [self] : [],
      mentionsSelf: ask,
      attachments: [],
      voice: true,
      ...(ask && { replyHandle: randomBytes(32).toString('base64url') }),
    });
    return { event, participant: senderId };
  }

  return {
    async handle(body: unknown): Promise<unknown> {
      const parsed = request.safeParse(body);
      if (!parsed.success) throw new RpcError(400);
      const call = parsed.data;
      if (
        'sender' in call &&
        (call.sender === self || (isDirectChat(groupId) && call.sender !== groupId))
      )
        throw new RpcError(403);
      const prefix = `voice-${call.callId}-`;
      switch (call.op) {
        case 'brief':
          // Intake makes no model calls, so the router's order for a call fails here.
          if (mode !== 'live') throw new RpcError(403);
          return callLocal(core, '/v1/voice-brief', { reason: call.reason }, { timeoutMs: 4_500 });
        case 'turns': {
          let added = false;
          for (const turn of call.turns) {
            const fromMe = turn.speaker === 'agent';
            if (!turn.text.trim()) continue;
            // A repeated line is a duplicate, as a repeated webhook is.
            if (
              options.accept(line(prefix + turn.id, call.sender, fromMe, turn.text, turn.at, false))
            )
              added = true;
          }
          if (added) options.wake();
          return {};
        }
        case 'ask': {
          const messageId = prefix + call.id;
          const waiting = held.get(messageId);
          if (waiting) return waiting.promise;
          // Intake answers nothing, and a question seen before has had its chance.
          if (mode !== 'live') return { late: true };
          if (!options.accept(line(messageId, call.sender, false, call.text, Date.now(), true)))
            return { late: true };
          options.wake();
          const { promise, resolve } = Promise.withResolvers<Answer>();
          const timer = setTimeout(() => settle(messageId, { late: true }), call.deadlineMs);
          held.set(messageId, { promise, resolve, timer });
          return promise;
        }
        case 'ended':
          for (const messageId of [...held.keys()])
            if (messageId.startsWith(prefix)) settle(messageId, { late: true });
          return {};
      }
    },
    /** Whether the call still waits for this answer. */
    waiting: (messageId: string) => held.has(messageId),
    /** Gives the call its answer. False when it no longer waits: the answer is late. */
    answer: (messageId: string, words: string) => settle(messageId, { answer: words }),
    /** Tells every waiting call that its answer will be late, so that the adapter can stop. */
    stop() {
      for (const messageId of [...held.keys()]) settle(messageId, { late: true });
    },
  };
}

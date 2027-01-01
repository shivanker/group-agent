// API requests that tool-permit sends with credentials this project never holds. A request can
// wait for its owner far longer than a reply can, so the core keeps it and asks for the outcome.
import type { Gateway } from '../shared/gateway.ts';
import { openStates, type ApiAnswer, type ApiRequest } from '../shared/permit.ts';
import { written } from './evidence.ts';
import type { ApiCall, Job, Memory } from './memory/index.ts';
import { redactKnown } from './redact.ts';

/** How many requests of one message may wait for the owner at once. */
export const maxWaiting = 2;
/** The room for an outcome. The prompt that tells the group of it cannot shorten it. */
const outcomeRoom = 60_000;
/** tool-permit lets a call wait for 20 minutes. After this long, no outcome is expected. */
const giveUpMs = 25 * 60_000;

// An answer is shown to the group. No link in it has a grant, so a reply could not carry one.
const clean = (answer: ApiAnswer): ApiAnswer => ({
  ...answer,
  text: redactKnown(answer.text).replace(written, '[link]'),
});

/** A sent request as a later prompt shows it. A link in it was resolved, so mask it again. */
export const shown = (request: ApiRequest): ApiRequest =>
  JSON.parse(JSON.stringify(request), (_key, value) =>
    typeof value === 'string' ? value.replace(written, '[link]') : value,
  );

/** What the model is told about a request: its result, or what is certain without one. */
export function told({ status, text }: ApiAnswer) {
  if (openStates.includes(status))
    return {
      waiting: true,
      note:
        (status === 'pending'
          ? 'When last seen, this request had not run and waited for the owner’s approval.'
          : status === 'uncertain'
            ? 'It is not certain yet whether this request was taken. If it was, it waits for the owner’s approval or is on its way.'
            : 'This request was approved and is on its way. Its result is not known yet.') +
        ' Do not send it again and do not wait for it: the app posts the outcome later by itself. Do what else the message asks for, then answer and say in one line what you asked the owner to approve.',
    };
  if (['sent', 'unknown', 'unresolved'].includes(status))
    return {
      status: 'unknown',
      note: 'It is not known whether this request was carried out, or still will be. Never send it again. Say so, and that someone should check at the service first.',
      ...(text ? { answer: text } : {}),
    };
  return { status, answer: text };
}

/** Sends one request, at most once for this message, whatever happens to the job afterwards. */
export async function requestApi(
  memory: Memory,
  job: Job,
  gate: Gateway,
  request: ApiRequest,
  room: number,
) {
  const row = memory.startCall(job, request);
  if (row === undefined)
    return { error: 'This message has already sent exactly this request. It was not sent again.' };
  // A failure here can come after tool-permit took the request.
  const answer = await gate
    .api(request, room)
    .then(clean)
    .catch(() => ({ status: 'unknown', text: '' }));
  memory.answerCall(row, answer);
  return told(answer);
}

/** Asks once for the outcome of every waiting call. tool-permit can hold each for 45 seconds. */
export async function checkCalls(
  memory: Memory,
  gate: (call: ApiCall) => Gateway,
  signal?: AbortSignal,
): Promise<void> {
  await Promise.all(
    memory.waitingCalls().map(async (call) => {
      const { connection, method, path } = call.request;
      const answer = await gate(call)
        .checkApi({ id: call.id!, connection, method, path }, outcomeRoom)
        .catch(() => undefined);
      if (signal?.aborted) return;
      // An error that names no call says nothing about this one.
      if (answer?.id === call.id && answer && !openStates.includes(answer.status))
        memory.settleCall(call.row, clean(answer));
      else if (Date.now() - call.time >= giveUpMs)
        memory.settleCall(call.row, { id: call.id, status: 'unresolved', text: '' });
    }),
  );
}

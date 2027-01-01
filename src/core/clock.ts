// One clock runs for a whole answer: its turns, its lookups and every new try of its job.
import { callTimeoutMs } from '../shared/gateway.ts';
import type { Completion, ModelClient } from '../shared/models.ts';

/** How long an answer may take from when its job is first taken. */
const answerMs = 180_000;
/** When lookups end, so that there is time left to write the answer. */
const lookupMs = 150_000;
/** What a request or a change needs before lookups end. tool-permit alone can hold one for 45 s. */
export const requestMs = 60_000;

export class OutOfTime extends Error {}

/** Milliseconds since 1970. Setting the system's clock does not move them while the core runs. */
export const steadyNow = () => performance.timeOrigin + performance.now();

function within<T>(work: () => Promise<T>, ms: number): Promise<T> {
  const { promise, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => reject(new OutOfTime()), ms);
  return Promise.race([work(), promise]).finally(() => clearTimeout(timer));
}

export class Clock {
  readonly #started: number;
  readonly #now: () => number;
  constructor(started?: number, now = steadyNow) {
    this.#started = started ?? now();
    this.#now = now;
  }

  /** Milliseconds until the answer has to be there. */
  left() {
    return this.#started + answerMs - this.#now();
  }

  /** Milliseconds until no lookup starts or goes on. */
  lookups() {
    return this.#started + lookupMs - this.#now();
  }

  /** Makes a lookup, but abandons it when lookups end. */
  async lookup<T>(work: () => Promise<T>): Promise<T> {
    if (this.lookups() <= 0) throw new OutOfTime();
    return within(work, this.lookups());
  }

  /** Calls a model, with what is left of the time at most. */
  async complete(models: Pick<ModelClient, 'complete'>, request: Completion, left = this.left()) {
    const timeoutMs = Math.min(callTimeoutMs, Math.floor(left));
    // The gate takes no shorter time, and no model answers in less.
    if (timeoutMs < 1000) throw new OutOfTime();
    return within(() => models.complete({ ...request, timeoutMs }), timeoutMs);
  }
}

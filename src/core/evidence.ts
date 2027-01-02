import { createHash } from 'node:crypto';
import { maskLinks, citationSnippet } from '../shared/links.ts';
import type { Asker, Claim, DatedNote, Job, Memory, Note, Passage } from './memory/index.ts';

export function clip(text: string, limit: number) {
  return text.length <= limit ? text : text.slice(0, limit - 1) + '…';
}

/** A link that someone typed out, and the label that stands for a member without a name. */
export const written = /https?:\/\/[^\s<>"')\]]+/gi;
export const memberLabel = /\bmember-[a-f0-9]{10}\b/gi;

export function member(senderId: string) {
  return 'member-' + createHash('sha256').update(senderId).digest('hex').slice(0, 10);
}

/** A member as a prompt shows them: their name if an import gave one, otherwise a label. */
export function shownName({ senderId, name }: Pick<Asker, 'senderId' | 'name'>) {
  return name ? clip(visibleText(name), 80) : member(senderId);
}

export function visibleText(text: string, reference?: (url: string) => string) {
  return maskLinks(text, reference).replace(/@\d{5,}(?!\d)/g, '@member');
}

// Match the same words used for full-text search. Work only on projected
// text, so shortening cannot expose a fragment of a private URL or mention.
export const words = /[\p{L}\p{N}\p{M}]+/gu;
function locate(text: string, terms: Set<string>) {
  if (terms.size) {
    for (const word of text.matchAll(words)) {
      if (terms.has(word[0].toLowerCase())) return word.index;
    }
  }
  return 0;
}

/**
 * An attachment as a prompt shows it. One that was shortened also says which one of its message it
 * is, from which character on "text" is, where to read on and how long it is as a whole.
 */
export type Part = {
  path: string;
  text: string;
  number?: number;
  from?: number;
  next?: number;
  length?: number;
};
export type Shown = ReturnType<Evidence['add']>;
/** Nothing is shortened below this many characters. */
export const shortest = 2000;
/** About what the marks of a shortened attachment take up. */
const marks = 100;

// A short-lived, per-request map. Never serialize a ChatEvent to a provider:
// it contains chat identifiers, transport capabilities and mention metadata.
export class Evidence {
  readonly #memory: Memory;
  /** Without a job, as for another agent's question, nothing is observed and nothing written. */
  readonly #job: Job | undefined;
  readonly #refs = new Map<string, string>();
  readonly #items = new Map<string, Passage>();
  readonly #urls: string[] = [];
  readonly #whole = new WeakMap<Part, { number: number; text: string; hit: number }>();
  readonly #includeLinks: boolean;
  constructor(memory: Memory, job: Job | undefined, includeLinks = false) {
    this.#memory = memory;
    this.#job = job;
    this.#includeLinks = includeLinks;
  }
  link(url: string) {
    let index = this.#urls.indexOf(url);
    if (index < 0) index = this.#urls.push(url) - 1;
    return '[u' + (index + 1) + ']';
  }
  resolveLinks(text: string) {
    return text.replace(/\[u(\d+)\]/g, (_token, n: string) => {
      const url = this.#urls[Number(n) - 1];
      if (!url) throw new Error('Unknown URL reference');
      return url;
    });
  }
  question(text: string) {
    return visibleText(text, this.#includeLinks ? (url) => this.link(url) : undefined);
  }
  #reference(item: Passage) {
    const { event } = item;
    if (this.#job && !this.#refs.has(event.messageId)) this.#memory.observe(this.#job, event);
    const ref = this.#refs.get(event.messageId) ?? 'm' + (this.#refs.size + 1);
    this.#refs.set(event.messageId, ref);
    this.#items.set(ref, item);
    return ref;
  }
  /** A message as a prompt shows it, whole. "query" says what to keep of a long attachment. */
  add(item: Passage, query = '') {
    const { event } = item;
    const ref = this.#reference(item);
    const terms = new Set(query.toLowerCase().match(words)?.slice(0, 32));
    let body = this.question(event.text);
    // An earlier answer ends with its own source lines. Their refs mean nothing in this request.
    if (event.fromMe) body = body.replace(/^\[m\d+\] /gm, '- ');
    return {
      ref,
      time: new Date(event.timestamp).toISOString(),
      // The agent's own account. Its earlier replies are stored like any other message.
      sender: event.fromMe ? 'you' : shownName({ senderId: event.senderId, name: item.name }),
      kind: event.kind,
      origin: event.origin,
      forwarded: event.forwarded,
      text: body,
      attachments: item.derived.map(({ path, text: raw }, index): Part => {
        const text = visibleText(raw);
        const part = { path, text };
        this.#whole.set(part, { number: index + 1, text, hit: locate(text, terms) });
        return part;
      }),
      pending: item.pending,
      failed: item.failed,
    };
  }
  /**
   * Takes that many characters off the attachments of some shown messages, from the longest one
   * first. What stays of one is its beginning, or the part around the words of the query.
   */
  shorten(items: Shown[], excess: number) {
    const parts = items.flatMap((item) => item.attachments);
    for (const part of parts.sort((a, b) => b.text.length - a.text.length)) {
      const long = part.text.length;
      if (excess <= 0 || long <= shortest + marks) return;
      const size = Math.max(shortest, long - excess - marks);
      excess -= long - size - marks;
      const { number, text, hit } = this.#whole.get(part)!;
      const from = hit < size / 2 ? 0 : Math.min(hit - Math.floor(size / 3), text.length - size);
      const next = from + size;
      Object.assign(part, {
        text: text.slice(from, next),
        number,
        from,
        next: next < text.length ? next : undefined,
        length: text.length,
      });
    }
  }
  /** The whole text of one attachment, if the message was shown and has it. */
  attachment(ref: string, number: number): Part | undefined {
    const part = this.#items.get(ref)?.derived[number - 1];
    return part && { path: part.path, text: visibleText(part.text) };
  }
  /** Whether a prompt of this request has used a reference such as m12 or u3. */
  knows(ref: string) {
    return this.#items.has(ref) || (ref[0] === 'u' && !!this.#urls[Number(ref.slice(1)) - 1]);
  }
  #references(ids: string[]) {
    return ids.flatMap((id) => {
      const item = this.#memory.get(id);
      return item ? [this.#reference(item)] : [];
    });
  }
  /** The facts on a memory page, each with the messages behind it. */
  claims(claims: Claim[]) {
    return claims.map(({ text, sourceIds }) => ({
      text: visibleText(text),
      refs: this.#references(sourceIds),
    }));
  }
  note(note: Note | DatedNote) {
    return {
      category: note.category,
      status: note.status,
      title: visibleText(note.title),
      text: visibleText(note.text),
      // The day of the newest message behind the note, so that notes can be put in order.
      ...('time' in note ? { date: new Date(note.time).toISOString().slice(0, 10) } : {}),
      refs: this.#references(note.sourceIds),
    };
  }
  passages(refs: string[]) {
    return [...new Set(refs)].map((ref) => {
      const item = this.#items.get(ref);
      if (!item) throw new Error('Unknown evidence');
      return item;
    });
  }
  ids(refs: string[]) {
    return this.passages(refs).map((item) => item.event.messageId);
  }
  citations(refs: string[]) {
    const unique = [...new Set(refs)];
    return unique
      .flatMap((ref) => {
        const item = this.#items.get(ref);
        if (!item) return [];
        const event = item.event;
        const time =
          new Date(event.timestamp).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
        // Mask private values before clipping, then check the actual excerpt.
        // Truncation can turn an ordinary word ending into a bare domain.
        const masked = visibleText(event.text).replace(/\s+/gu, ' ').trim();
        const snippet = citationSnippet(clip(masked, 96));
        const kind = item.derived[0]?.path ?? event.attachments[0]?.kind ?? 'message';
        return [`[${ref}] ${time} · ${snippet || kind}`];
      })
      .slice(0, 4);
  }
}

export function parseObject(text: string): unknown {
  return JSON.parse(
    text
      .trim()
      // A model sometimes fences its object, also with more than three backticks.
      .replace(/^\x60{3,}(?:json)?\s*/i, '')
      .replace(/\s*\x60{3,}$/, ''),
  );
}

import { createHash } from 'node:crypto';
import { maskLinks, citationSnippet } from '../shared/links.ts';
import type { Memory, Note, Passage } from './memory/index.ts';

export function clip(text: string, limit: number) {
  return text.length <= limit ? text : text.slice(0, limit - 1) + '…';
}

export function member(senderId: string) {
  return 'member-' + createHash('sha256').update(senderId).digest('hex').slice(0, 10);
}

export function visibleText(text: string, reference?: (url: string) => string) {
  return maskLinks(text, reference).replace(/@\d{5,}(?!\d)/g, '@member');
}

// A short-lived, per-request map. Never serialize a ChatEvent to a provider:
// it contains chat identifiers, transport capabilities and mention metadata.
export class Evidence {
  readonly #memory: Memory;
  readonly #refs = new Map<string, string>();
  readonly #items = new Map<string, Passage>();
  readonly #urls: string[] = [];
  readonly #includeLinks: boolean;
  constructor(memory: Memory, includeLinks = false) {
    this.#memory = memory;
    this.#includeLinks = includeLinks;
  }
  link(url: string) {
    let index = this.#urls.indexOf(url);
    if (index < 0) {
      if (this.#urls.length >= 256) return '[link]';
      index = this.#urls.push(url) - 1;
    }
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
    const ref = this.#refs.get(event.messageId) ?? 'm' + (this.#refs.size + 1);
    this.#refs.set(event.messageId, ref);
    this.#items.set(ref, item);
    return ref;
  }
  add(item: Passage, limit = 2400) {
    const { event } = item;
    const ref = this.#reference(item);
    const items = item.derived.slice(0, 5);
    return {
      ref,
      time: new Date(event.timestamp).toISOString(),
      sender: member(event.senderId),
      kind: event.kind,
      origin: event.origin,
      forwarded: event.forwarded,
      text: clip(this.question(event.text), limit),
      attachments: items.map((x) => ({
        path: x.path,
        text: clip(visibleText(x.text), Math.floor(limit / items.length)),
      })),
      pending: item.pending,
      failed: item.failed,
    };
  }
  note(note: Note) {
    const refs = note.sourceIds.slice(0, 8).flatMap((id) => {
      const item = this.#memory.get(id);
      return item ? [this.#reference(item)] : [];
    });
    return {
      category: note.category,
      status: note.status,
      title: clip(visibleText(note.title), 120),
      text: clip(visibleText(note.text), 600),
      refs,
    };
  }
  ids(refs: string[]) {
    return [
      ...new Set(
        refs.map((ref) => {
          const item = this.#items.get(ref);
          if (!item) throw new Error('Unknown evidence');
          return item.event.messageId;
        }),
      ),
    ];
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
        // Do not echo potentially sensitive URL parameters in source snippets.
        const snippet = clip(citationSnippet(visibleText(event.text)), 96);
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
      .replace(/^\x60{3}(?:json)?\s*/i, '')
      .replace(/\s*\x60{3}$/, ''),
  );
}

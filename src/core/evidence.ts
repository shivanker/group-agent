import { createHash } from 'node:crypto';
import type { Memory, Note, Passage } from './memory/index.ts';

export function clip(text: string, limit: number) {
  return text.length <= limit ? text : text.slice(0, limit - 1) + '…';
}

export function member(senderId: string) {
  return 'member-' + createHash('sha256').update(senderId).digest('hex').slice(0, 10);
}

export function visibleText(text: string) {
  return text.replace(/@\d{5,}(?!\d)/g, '@member');
}

// A short-lived, per-request map. Never serialize a ChatEvent to a provider:
// it contains chat identifiers, transport capabilities and mention metadata.
export class Evidence {
  readonly #memory: Memory;
  readonly #refs = new Map<string, string>();
  readonly #items = new Map<string, Passage>();
  constructor(memory: Memory) {
    this.#memory = memory;
  }
  add(item: Passage, limit = 2400) {
    const { event } = item;
    const ref = this.#refs.get(event.messageId) ?? 'm' + (this.#refs.size + 1);
    this.#refs.set(event.messageId, ref);
    this.#items.set(ref, item);
    return {
      ref,
      time: new Date(event.timestamp).toISOString(),
      sender: member(event.senderId),
      kind: event.kind,
      origin: event.origin,
      forwarded: event.forwarded,
      text: clip(visibleText(event.text), limit),
      attachments: item.derived
        .slice(0, 5)
        .map((x) => ({ path: x.path, text: clip(visibleText(x.text), limit) })),
      pending: item.pending,
      failed: item.failed,
    };
  }
  note(note: Note) {
    const refs = note.sourceIds.slice(0, 8).flatMap((id) => {
      const item = this.#memory.get(id);
      return item ? [this.add(item).ref] : [];
    });
    return {
      category: note.category,
      status: note.status,
      title: clip(note.title, 120),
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
        const snippet = clip(
          visibleText(event.text)
            .replace(/https?:\/\/\S+/gi, '[link]')
            .replace(/\s+/g, ' ')
            .trim(),
          96,
        );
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

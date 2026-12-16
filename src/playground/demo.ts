import type { ModelClient } from '../shared/models.ts';
import type { ChatEvent } from '../shared/event.ts';
import { Memory } from '../core/memory/index.ts';

const conversation = [
  ['Sam', 'Could we release on Friday?'],
  ['Alex', 'Friday is too early. We still need to finish testing.'],
  ['Jo', 'Meeting at the garden café, by the station, at noon.'],
  ['Sam', 'Sam will bring the snacks. Alex is bringing the drinks.'],
  ['Alex', 'Testing is done. The release is confirmed for Monday at 10 am UTC.'],
];

// Only synthetic or explicitly selected intake messages enter this temporary index.
// It never receives questions, attachments or model output. No workers run here.
export function temporaryIndex(
  dataDir: string,
  groupId: string,
  rows = conversation.map(([senderId, text], i) => ({
    senderId: senderId!,
    text: text!,
    timestamp: Date.UTC(2026, 10, 19, 10, i * 8),
    forwarded: false,
  })),
) {
  const memory = new Memory({
    dataDir,
    groupId,
    embeddings: false,
    pages: false,
    fetchImportedLinks: false,
  });
  for (const [i, row] of rows.entries()) {
    const event: ChatEvent = {
      groupId,
      eventId: 'e' + i,
      messageId: 's' + i,
      kind: 'message',
      origin: 'history',
      fromMe: false,
      mentionsSelf: false,
      mentions: [],
      attachments: [],
      ...row,
    };
    memory.ingest(event);
  }
  return memory;
}

// A small extractive fixture. It only knows what the actual tools returned.
export const simulation: ModelClient = {
  async complete({ role, prompt, files }) {
    if (files?.length)
      return (
        'Simulated description · ' +
        files.length +
        ' visual input(s). Offline mode cannot interpret the contents.'
      );
    const { question, current, quoted, history } = JSON.parse(prompt);
    const query = /release|launch|friday|monday/i.test(question)
      ? 'release'
      : /meet|where|café/i.test(question)
        ? 'meeting'
        : /snack|drink|bring/i.test(question)
          ? 'snacks'
          : question.slice(0, 256).trim();
    if (!history.length) return JSON.stringify({ action: 'search_group', query });
    type Hit = { ref: string; text: string };
    const hits: Hit[] = JSON.parse(history[0].result);
    const source: Hit | undefined =
      quoted ??
      (query === 'release' ? hits.find((hit) => hit.text.includes('confirmed')) : hits[0]);
    let text = 'No matching message in the sample conversation.';
    if (source) {
      text = source.text;
      if (!quoted && query === 'release' && role === 'smart')
        text = 'Monday at 10 am UTC. Friday was a proposal.';
      else if (!quoted && query === 'snacks' && role === 'smart')
        text = 'Sam is bringing snacks. Alex is bringing drinks.';
      else if (quoted) text = 'The quoted message says “' + text + '”';
    }
    if (current.attachments.length) text += ' The offline model cannot interpret uploaded media.';
    return JSON.stringify({ action: 'answer', text, sources: source ? [source.ref] : [] });
  },
  async transcribe() {
    return { text: 'Simulated transcript · speech recognition is unavailable offline.' };
  },
  async embed() {
    throw new Error('Offline search uses text only');
  },
};

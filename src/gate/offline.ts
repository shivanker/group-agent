// Deterministic fixtures for a credential-free replay. Never invoke or fall
// back to these from live provider code.
import type { ModelClient } from '../shared/models.ts';
import type { Audit } from './audit.ts';
import type { Transport } from './network.ts';
import { Denied } from './audit.ts';

export async function offlineResolve(url: URL) {
  if (url.hostname !== 'example.org') throw new Denied('disallowed destination');
  // The fixture never resolves real DNS and no connection will be made.
  return '192.0.2.1';
}

export const offlineTransport: Transport = async (req, stats) => {
  if (req.method !== 'GET' || req.url.href !== 'https://example.org/schedule')
    throw new Error('No fixture');
  const body = Buffer.from('The revised schedule confirms Monday.');
  stats.status = 200;
  stats.bytesIn = body.length;
  return { status: 200, headers: { 'content-type': 'text/plain' }, body };
};

export function offlineModels(audit: Audit, trace: string): ModelClient {
  async function fixture<T>(
    operation: 'complete' | 'transcribe' | 'embed',
    label: string,
    reply: () => T,
  ) {
    return audit.track(
      { operation, trace, method: 'POST', model: 'fixture-' + label, provider: 'offline' },
      async (stats) => {
        const response = reply();
        stats.status = 200;
        stats.bytesIn = Buffer.byteLength(JSON.stringify(response));
        return response;
      },
    );
  }
  return {
    transcribe: async () =>
      fixture('transcribe', 'speech', () => ({
        text: 'Could we release Friday?',
        segments: [{ start: 0, end: 1, text: 'Could we release Friday?' }],
      })),
    embed: async (text) => fixture('embed', 'embedding', () => [/release/i.test(text) ? 1 : 0, 1]),
    complete: async (request) =>
      fixture('complete', request.role, () => {
        if (request.system.startsWith('Screen text')) return '{"secrets":[]}';
        if (request.role === 'quick') return 'The revised schedule confirms Monday.';
        const context = JSON.parse(request.prompt);
        if (context.batch) return '{"notes":[]}';
        if (context.operationsLeft)
          return JSON.stringify({
            skip: context.notes.map((note: { id: string }) => note.id),
            done: true,
          });
        if (!context.history?.length) return '{"action":"search_group","query":"release"}';
        const source = context.recent.findLast(
          (item: { text: string }) => item.text === 'Confirmed for Monday.',
        );
        if (!source) return '{"action":"answer","text":"No matching synthetic confirmation."}';
        return JSON.stringify({
          action: 'answer',
          text: 'Monday. Friday was a proposal.',
          sources: [source.ref],
        });
      }),
  };
}

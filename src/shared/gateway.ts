import { z } from 'zod';
import { githubRequest, issueChange, type GithubRequest, type IssueChange } from './github.ts';
import type { ModelClient } from './models.ts';
import { callLocal, type Endpoint } from './rpc.ts';
import { resultSchema, type SearchResult } from './search.ts';

export const traceId = z.string().regex(/^[0-9a-f]{32}$/);
const encoded = z
  .string()
  .min(1)
  .max(32 * 1024 * 1024);
const file = z.strictObject({
  mime: z.enum([
    'image/png',
    'image/jpeg',
    'image/gif',
    'image/webp',
    'application/pdf',
    'video/mp4',
    'video/webm',
    'video/3gpp',
    'video/quicktime',
  ]),
  data: encoded,
  label: z.string().max(128).optional(),
});
export const operation = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('complete'),
    trace: traceId,
    role: z.enum(['smart', 'quick']),
    prompt: z.string().max(200_000),
    system: z.string().max(16_000),
    files: z.array(file).max(8).optional(),
  }),
  z.strictObject({
    op: z.literal('transcribe'),
    trace: traceId,
    data: encoded,
    mime: z.literal('audio/mpeg'),
  }),
  z.strictObject({ op: z.literal('embed'), trace: traceId, text: z.string().min(1).max(8192) }),
  z.strictObject({ op: z.literal('page'), trace: traceId, url: z.string().min(1).max(4096) }),
  z.strictObject({
    op: z.literal('search'),
    trace: traceId,
    terms: z.array(z.string().max(100)).max(10),
  }),
  z.strictObject({ op: z.literal('github'), trace: traceId, ...githubRequest.shape }),
  z.strictObject({ op: z.literal('issue'), trace: traceId, ...issueChange.shape }),
]);

export interface Gateway extends ModelClient {
  read(url: string): Promise<string>;
  search(terms: string[]): Promise<SearchResult[]>;
  github(request: GithubRequest): Promise<unknown>;
  /** Files an issue, or changes one, where the operator allowed it. */
  issue(change: IssueChange): Promise<unknown>;
}

export function remoteGate(endpoint: Endpoint, trace: string): Gateway {
  const call = (body: Record<string, unknown>) =>
    callLocal(endpoint, '/v1/run', { ...body, trace }, { timeoutMs: 300_000 });
  return {
    complete: async ({ role, system, prompt, files }) => {
      const encodedFiles = files?.map((file) => ({ ...file, data: file.data.toString('base64') }));
      return z
        .string()
        .parse(await call({ op: 'complete', role, system, prompt, files: encodedFiles }));
    },
    transcribe: async (data, mime) =>
      z
        .object({
          text: z.string(),
          segments: z
            .array(z.object({ text: z.string(), start: z.number(), end: z.number() }))
            .optional(),
        })
        .parse(await call({ op: 'transcribe', data: data.toString('base64'), mime })),
    embed: async (text) => z.array(z.number()).parse(await call({ op: 'embed', text })),
    read: async (url) => z.string().parse(await call({ op: 'page', url })),
    search: async (terms) => z.array(resultSchema).parse(await call({ op: 'search', terms })),
    github: (request) => call({ op: 'github', ...request }),
    issue: (change) => call({ op: 'issue', ...change }),
  };
}

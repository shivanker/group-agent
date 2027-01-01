import { z } from 'zod';
import { githubRequest, issueChange, type GithubRequest, type IssueChange } from './github.ts';
import type { ModelClient } from './models.ts';
import {
  apiAnswer,
  apiCheck,
  apiConnection,
  apiRequest,
  type ApiAnswer,
  type ApiCheck,
  type ApiConnection,
  type ApiRequest,
} from './permit.ts';
import { callLocal, type Endpoint } from './rpc.ts';
import { resultSchema, type SearchResult } from './search.ts';

/** The most characters one model call may carry. Keep what is sent well below it. */
export const maxPrompt = 300_000;
export const maxSystem = 80_000;
/** Files in one model call, such as the frames of a video. */
export const maxFiles = 200;
/** How long a provider may take for one call, and the longest a caller can ask for. */
export const callTimeoutMs = 180_000;
export const maxCallTimeoutMs = 300_000;
/** Characters of a lookup's result that the gate returns when the core names no other room. */
export const defaultRoom = 100_000;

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
const room = z.number().int().min(1000).max(maxPrompt).optional();
export const operation = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('complete'),
    trace: traceId,
    role: z.enum(['smart', 'quick']),
    prompt: z.string().max(maxPrompt),
    system: z.string().max(maxSystem),
    files: z.array(file).max(maxFiles).optional(),
    cuts: z.array(z.number().int().positive().max(maxPrompt)).max(64).optional(),
    timeoutMs: z.number().int().min(1000).max(maxCallTimeoutMs).optional(),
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
  z.strictObject({ op: z.literal('github'), trace: traceId, room, ...githubRequest.shape }),
  z.strictObject({ op: z.literal('issue'), trace: traceId, ...issueChange.shape }),
  z.strictObject({ op: z.literal('api-list'), trace: traceId }),
  z.strictObject({ op: z.literal('api'), trace: traceId, room, ...apiRequest.shape }),
  z.strictObject({ op: z.literal('api-check'), trace: traceId, room, ...apiCheck.shape }),
]);

// "room" is how many characters of JSON the caller can still take. The gate ends a longer result
// there and says so.
export interface Gateway extends ModelClient {
  read(url: string): Promise<string>;
  search(terms: string[]): Promise<SearchResult[]>;
  github(request: GithubRequest, room?: number): Promise<unknown>;
  /** Files an issue, or changes one, where the operator allowed it. */
  issue(change: IssueChange): Promise<unknown>;
  /** The services that tool-permit lets this agent ask for. */
  apiConnections(): Promise<ApiConnection[]>;
  /** Hands one request to tool-permit. A failure can leave it unknown whether it was sent. */
  api(request: ApiRequest, room?: number): Promise<ApiAnswer>;
  /** The outcome of an earlier request, which is never sent again. */
  checkApi(check: ApiCheck, room?: number): Promise<ApiAnswer>;
}

export function remoteGate(endpoint: Endpoint, trace: string): Gateway {
  // Wait a little longer than the gate does, so that its own error arrives.
  const call = (body: Record<string, unknown>, timeoutMs = maxCallTimeoutMs) =>
    callLocal(endpoint, '/v1/run', { ...body, trace }, { timeoutMs: timeoutMs + 10_000 });
  return {
    complete: async ({ files, timeoutMs, ...request }) => {
      const encodedFiles = files?.map((file) => ({ ...file, data: file.data.toString('base64') }));
      return z
        .string()
        .parse(
          await call({ op: 'complete', ...request, files: encodedFiles, timeoutMs }, timeoutMs),
        );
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
    github: (request, room) => call({ op: 'github', ...request, room }),
    issue: (change) => call({ op: 'issue', ...change }),
    apiConnections: async () => z.array(apiConnection).parse(await call({ op: 'api-list' })),
    api: async (request, room) => apiAnswer.parse(await call({ op: 'api', ...request, room })),
    checkApi: async (check, room) =>
      apiAnswer.parse(await call({ op: 'api-check', ...check, room })),
  };
}

import { z } from 'zod';
import { resultSchema, termsSchema, type SearchResult } from '../shared/search.ts';
import { Denied } from './audit.ts';
import { send, webUrl, type Response } from './network.ts';
import type { WebPolicy } from './pages.ts';

const url = new URL('https://mcp.parallel.ai/mcp');
const version = '2025-06-18';
const resultSet = z.object({ results: z.array(resultSchema) });
const rpc = z.object({
  id: z.number(),
  result: z.object({
    isError: z.boolean().optional(),
    structuredContent: z.unknown().optional(),
    content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
  }),
});

function resultOf(response: Response, id: number) {
  const text = response.body.toString('utf8');
  const messages = response.headers['content-type']?.includes('text/event-stream')
    ? text
        .split(/\r?\n\r?\n/)
        .map((block) =>
          block
            .split(/\r?\n/)
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trimStart())
            .join('\n'),
        )
        .filter(Boolean)
    : [text];
  for (const message of messages) {
    const parsed = rpc.safeParse(JSON.parse(message));
    if (parsed.success && parsed.data.id === id && !parsed.data.result.isError)
      return parsed.data.result;
  }
  throw new Error('Search service error');
}

function results(response: Response): SearchResult[] {
  const result = resultOf(response, 2);
  const structured = result.structuredContent ?? JSON.parse(result.content?.[0]?.text ?? 'null');
  return resultSet
    .parse(structured)
    .results.flatMap((item) => {
      try {
        webUrl(item.url);
      } catch {
        return [];
      }
      return [
        {
          url: item.url,
          title: item.title?.slice(0, 300),
          excerpts: item.excerpts.slice(0, 2).map((text) => text.slice(0, 1000)),
        },
      ];
    })
    .slice(0, 5);
}

// One short-lived MCP session, one fixed tool and no passthrough arguments.
export async function searchWeb(
  policy: WebPolicy,
  trace: string,
  words: string[],
): Promise<SearchResult[]> {
  let session: string | undefined;
  const request = <T>(
    method: string,
    params: unknown,
    id: number | undefined,
    parse: (res: Response) => T,
  ) => {
    return policy.audit.track(
      { trace, method: 'POST', provider: 'parallel', url, operation: 'search' },
      async (progress) => {
        if (!policy.search) throw new Denied('search disabled');
        if (!termsSchema.safeParse(words).success) throw new Denied('invalid search terms');
        if (id === 1) policy.sources.takeSearch();
        const response = await (policy.transport ?? send)(
          {
            method: 'POST',
            url,
            timeoutMs: 25_000,
            headers: {
              'content-type': 'application/json',
              accept: 'application/json, text/event-stream',
              'mcp-protocol-version': version,
              ...(session ? { 'mcp-session-id': session } : {}),
            },
            body: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method, params })),
          },
          progress,
        );
        if (response.status < 200 || response.status >= 300)
          throw new Error('Search request failed');
        return parse(response);
      },
    );
  };
  session = await request(
    'initialize',
    {
      protocolVersion: version,
      capabilities: {},
      clientInfo: { name: 'group-agent', version: '0.1.0' },
    },
    1,
    (res) => {
      resultOf(res, 1);
      const key = res.headers['mcp-session-id'];
      return typeof key === 'string' ? key : undefined;
    },
  );
  await request('notifications/initialized', {}, undefined, () => undefined);
  const query = words.join(' ');
  const items = await request(
    'tools/call',
    {
      name: 'web_search',
      arguments: { objective: 'Find public sources for ' + query, search_queries: [query] },
    },
    2,
    results,
  );
  for (const item of items) policy.sources.searched(trace, item.url);
  return items;
}

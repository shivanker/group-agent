import { test } from 'node:test';
import assert from 'node:assert/strict';
import { searchTerms } from '../../src/shared/search.ts';
import { Audit, newTrace } from '../../src/gate/audit.ts';
import { Sources } from '../../src/gate/sources.ts';
import { searchWeb } from '../../src/gate/search.ts';
import type { Transport } from '../../src/gate/network.ts';

test('minimizes the tagged question and sends only a fixed MCP operation', async (t) => {
  const audit = new Audit(':memory:', 1);
  const sources = new Sources(':memory:', 'group');
  t.after(() => {
    audit.close();
    sources.close();
  });
  const trace = newTrace();
  const question =
    '@441231234567 please search the web for Node test runner? me@example.org https://foo.com/X +441234567890';
  const terms = searchTerms(question);
  assert.deepEqual(terms, ['Node', 'test', 'runner']);
  const calls: string[] = [];
  const transport: Transport = async (req) => {
    const body = JSON.parse(req.body!.toString());
    assert.equal(req.method, 'POST');
    assert.equal(req.url.href, 'https://mcp.parallel.ai/mcp');
    calls.push(body.method);
    if (body.method === 'tools/call') {
      assert.deepEqual(body.params, {
        name: 'web_search',
        arguments: {
          objective: 'Find public sources for Node test runner',
          search_queries: ['Node test runner'],
        },
      });
      assert.equal(req.headers?.['mcp-session-id'], 'session');
    }
    const result =
      body.id === 2
        ? {
            structuredContent: {
              results: [
                { url: 'https://nodejs.org/', excerpts: ['example'] },
                { url: 'http://127.0.0.1/', excerpts: [] },
              ],
            },
          }
        : {};
    return {
      status: body.id ? 200 : 202,
      headers: { 'content-type': 'text/event-stream', 'mcp-session-id': 'session' },
      body: Buffer.from(
        'event: message\r\ndata: ' + JSON.stringify({ id: body.id, result }) + '\r\n\r\n',
      ),
    };
  };
  const policy = { audit, sources, pages: false, search: true, transport };
  await assert.rejects(searchWeb({ ...policy, search: false }, trace, terms), /disabled/);
  await assert.rejects(searchWeb(policy, trace, ['raw chat history']), /invalid search terms/);
  assert.equal(calls.length, 0);
  assert.equal((await searchWeb(policy, trace, terms)).length, 1);
  assert.deepEqual(calls, ['initialize', 'notifications/initialized', 'tools/call']);
  assert.equal(sources.find('https://nodejs.org/'), 'search ' + trace);
  assert.equal(sources.find('http://127.0.0.1/'), undefined);
  for (let i = 0; i < 4; i++) sources.takeSearch();
  await assert.rejects(searchWeb(policy, trace, terms), /rate limited/);
  assert.equal(calls.length, 3);
});

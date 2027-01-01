import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  githubRequest,
  issueChange,
  parseIssueRepos,
  parseRepos,
} from '../../src/shared/github.ts';
import { Audit, newTrace } from '../../src/gate/audit.ts';
import { changeIssue, github } from '../../src/gate/github.ts';
import type { Transport } from '../../src/gate/network.ts';
import { Sources } from '../../src/gate/sources.ts';

const home = 'https://github.com/acme/widgets';
// The core receives the result as JSON, without undefined fields.
const wire = async (result: Promise<unknown>) => JSON.parse(JSON.stringify(await result));
const commit = {
  sha: 'a'.repeat(40),
  html_url: home + '/commit/' + 'a'.repeat(40),
  commit: { message: 'Fix login', author: { name: 'Ada', date: '2026-12-01T00:00:00Z' } },
};

// Answers by path with synthetic GitHub responses and records each request.
function fixture(t: TestContext, replies: Record<string, unknown | ((url: URL) => unknown)>) {
  const audit = new Audit(':memory:', 1);
  const sources = new Sources(':memory:', 'group');
  t.after(() => {
    audit.close();
    sources.close();
  });
  const calls: URL[] = [];
  const transport: Transport = async (req) => {
    assert.equal(req.method, 'GET');
    assert.equal(req.body, undefined);
    assert.equal(req.url.origin, 'https://api.github.com');
    assert.equal(req.headers?.authorization, 'Bearer synthetic-token');
    calls.push(req.url);
    const reply = replies[req.url.pathname];
    const found = typeof reply === 'function' ? reply(req.url) : reply;
    return {
      status: found === undefined ? 404 : 200,
      headers: {},
      body: Buffer.from(JSON.stringify(found ?? { message: 'Not Found' })),
    };
  };
  const policy = {
    audit,
    sources,
    transport,
    github: { repos: ['acme/widgets'], token: 'synthetic-token' },
  };
  return { policy, sources, calls };
}

test('reads only a configured repository and grants only its links', async (t) => {
  const { policy, sources, calls } = fixture(t, {
    '/repos/acme/widgets': {
      full_name: 'acme/widgets',
      default_branch: 'main',
      private: true,
      open_issues_count: 5,
      html_url: home,
    },
    '/repos/acme/widgets/commits': [commit],
    '/repos/acme/widgets/actions/runs': {
      total_count: 1,
      workflow_runs: [
        {
          name: 'CI',
          conclusion: 'success',
          head_sha: 'a'.repeat(40),
          html_url: 'https://evil.example/run',
        },
      ],
    },
    '/search/issues': { total_count: 2, items: [] },
  });
  const trace = newTrace();
  await assert.rejects(
    github({ ...policy, github: undefined }, trace, { repo: 'acme/widgets', query: 'overview' }),
    /github disabled/,
  );
  await assert.rejects(
    github(policy, trace, { repo: 'acme/secrets', query: 'overview' }),
    /repository not configured/,
  );
  assert.equal(calls.length, 0);

  // The configured spelling is sent, whatever case the caller used.
  const result = (await wire(
    github(policy, trace, { repo: 'Acme/Widgets', query: 'overview' }),
  )) as {
    openIssues: number;
    openPulls: number;
    latestCommits: { sha: string; url: string }[];
    ci: { conclusion: string; url?: string }[];
  };
  assert.deepEqual(calls.map((url) => url.pathname).sort(), [
    '/repos/acme/widgets',
    '/repos/acme/widgets/actions/runs',
    '/repos/acme/widgets/commits',
    '/search/issues',
  ]);
  assert.equal(
    calls.find((url) => url.pathname === '/search/issues')!.searchParams.get('q'),
    'repo:acme/widgets is:pr is:open',
  );
  assert.equal(result.openPulls, 2);
  assert.equal(result.openIssues, 3);
  assert.equal(result.latestCommits[0]!.sha, 'aaaaaaaaaa');
  assert.deepEqual(result.ci, [
    { workflow: 'CI', title: '', conclusion: 'success', sha: 'aaaaaaaaaa' },
  ]);
  assert.equal(sources.find(home), 'github ' + trace);
  assert.equal(sources.find(commit.html_url), 'github ' + trace);
  assert.equal(sources.find('https://evil.example/run'), undefined);
});

test('keeps caller text out of the endpoint and the search qualifiers', async (t) => {
  const { policy, calls } = fixture(t, {
    '/search/issues': {
      total_count: 2,
      items: [
        { number: 1, title: 'Login fails', state: 'closed', html_url: home + '/issues/1' },
        {
          number: 9,
          title: 'Rotate the key',
          state: 'closed',
          html_url: 'https://github.com/acme/secrets/issues/9',
        },
      ],
    },
    '/repos/acme/widgets/contents/docs/a%20b%23%3F.md': {
      type: 'file',
      name: 'a b#?.md',
      path: 'docs/a b#?.md',
      size: 5,
      content: Buffer.from('hello').toString('base64'),
      encoding: 'base64',
    },
  });
  const trace = newTrace();
  const ask = (request: object) =>
    wire(github(policy, trace, githubRequest.parse({ repo: 'acme/widgets', ...request })));

  const found = await ask({
    query: 'issues',
    state: 'closed',
    text: 'login OR repo:acme/secrets "x" NOT -label:bug',
  });
  assert.equal(
    calls[0]!.searchParams.get('q'),
    'repo:acme/widgets is:issue is:closed login repo acme secrets x label bug',
  );
  // A row from another repository is dropped, whatever the search returned.
  assert.deepEqual(
    found.items.map((item: { number: number }) => item.number),
    [1],
  );
  await assert.rejects(ask({ query: 'issue' }), /invalid operation/);

  for (const path of ['../../acme/secrets/contents/key', 'docs/./../..', 'a\\..\\b'])
    await assert.rejects(ask({ query: 'file', path }), /invalid operation/);
  assert.equal(calls.length, 1);
  assert.deepEqual(await ask({ query: 'file', path: '/docs/a b#?.md' }), {
    path: 'docs/a b#?.md',
    size: 5,
    lines: 1,
    from: 1,
    to: 1,
    text: 'hello',
  });
  assert.equal(calls[1]!.pathname, '/repos/acme/widgets/contents/docs/a%20b%23%3F.md');

  for (const ref of ['main/../../../secrets', '-x', 'a b', 'x?y=1'])
    assert.equal(githubRequest.safeParse({ repo: 'a/b', query: 'commit', ref }).success, false);
  assert.equal(githubRequest.safeParse({ repo: 'a/b', query: 'delete' }).success, false);
  assert.equal(
    githubRequest.safeParse({ repo: 'a/b', query: 'file', method: 'PUT' }).success,
    false,
  );
});

test('pages through a text file, lists a directory and reports what is missing', async (t) => {
  const lines = Array.from({ length: 900 }, (_, i) => 'line ' + (i + 1));
  const file = (content: Buffer, more = {}) => ({
    type: 'file',
    name: 'x',
    path: 'x',
    size: content.length,
    html_url: home + '/blob/main/x',
    content: content.toString('base64'),
    encoding: 'base64',
    ...more,
  });
  const { policy } = fixture(t, {
    '/repos/acme/widgets/contents/src/long.ts': file(Buffer.from(lines.join('\n'))),
    '/repos/acme/widgets/contents/logo.png': file(Buffer.from([137, 80, 0, 1])),
    '/repos/acme/widgets/contents/big.sql': file(Buffer.alloc(0), {
      size: 2_000_000,
      encoding: 'none',
    }),
    '/repos/acme/widgets/contents/src': [
      { type: 'file', name: 'long.ts', path: 'src/long.ts', size: 7000 },
      { type: 'dir', name: 'lib', path: 'src/lib', size: 0 },
    ],
  });
  const ask = (request: object, room?: number) =>
    wire(
      github(
        policy,
        newTrace(),
        githubRequest.parse({ repo: 'acme/widgets', query: 'file', ...request }),
        room,
      ),
    ) as Promise<Record<string, unknown>>;

  const whole = await ask({ path: 'src/long.ts' });
  assert.deepEqual([whole.lines, whole.from, whole.to], [900, 1, 900]);
  assert.equal(whole.text, lines.join('\n'));
  // With less room the pages follow on without a gap, each as full as it can be.
  const first = await ask({ path: 'src/long.ts' }, 4000);
  const next = await ask({ path: 'src/long.ts', line: Number(first.to) + 1 }, 4000);
  for (const page of [first, next]) {
    const shown = lines.slice(Number(page.from) - 1, Number(page.to));
    assert.equal(page.text, shown.join('\n'));
    const size = JSON.stringify(page).length;
    assert.ok(size <= 4000 && size > 3980, String(size));
  }
  assert.ok(Number(next.to) < 900);
  assert.equal((await ask({ path: 'src/long.ts', line: 5000 })).text, 'line 900');
  assert.equal((await ask({ path: 'logo.png' })).error, 'Not a text file.');
  assert.equal((await ask({ path: 'big.sql' })).error, 'Too large to read.');
  assert.deepEqual(await ask({ path: 'src' }), {
    path: 'src',
    entries: [
      { name: 'long.ts', type: 'file', size: 7000 },
      { name: 'lib', type: 'dir' },
    ],
  });
  assert.deepEqual(await ask({ path: 'gone.md' }), { error: 'Not found in acme/widgets.' });
});

test('a result fits the room of the caller, and the newest comments span two pages', async (t) => {
  const quoted = Array.from({ length: 300 }, () => '"'.repeat(100));
  const comments = Array.from({ length: 103 }, (_, i) => ({ body: 'comment ' + (i + 1) }));
  const { policy } = fixture(t, {
    '/repos/acme/widgets/contents/data.jsonl': {
      type: 'file',
      name: 'data.jsonl',
      path: 'data.jsonl',
      size: 30_299,
      content: Buffer.from(quoted.join('\n')).toString('base64'),
      encoding: 'base64',
    },
    '/repos/acme/widgets/contents/one-line.json': {
      type: 'file',
      name: 'one-line.json',
      path: 'one-line.json',
      size: 50_000,
      content: Buffer.from('"'.repeat(50_000)).toString('base64'),
      encoding: 'base64',
    },
    '/repos/acme/widgets/contents/many': Array.from({ length: 900 }, (_, i) => ({
      type: 'file',
      name: 'a-rather-long-generated-file-name-' + i + '.json',
      path: 'many/a-rather-long-generated-file-name-' + i + '.json',
      size: 1000 + i,
    })),
    '/repos/acme/widgets/issues/5': {
      number: 5,
      title: 'Busy',
      state: 'open',
      html_url: home + '/issues/5',
      body: 'x'.repeat(5000),
      comments: comments.length,
    },
    '/repos/acme/widgets/commits/HEAD': {
      ...commit,
      files: Array.from({ length: 300 }, (_, i) => ({ filename: `src/generated/${i}.ts` })),
    },
    '/repos/acme/widgets/issues/5/comments': (url: URL) => {
      const page = Number(url.searchParams.get('page'));
      return comments.slice((page - 1) * 100, page * 100);
    },
  });
  const ask = async (request: object, room?: number) => {
    const query = githubRequest.parse({ repo: 'acme/widgets', ...request });
    const result = await wire(github(policy, newTrace(), query, room));
    assert.ok(JSON.stringify(result).length <= (room ?? 100_000));
    return result;
  };

  // Escaping doubles each quote. The lines reported are the lines delivered.
  const file = await ask({ query: 'file', path: 'data.jsonl' }, 12_000);
  assert.equal(file.text.split('\n').length, file.to);
  assert.ok(file.to > 50 && file.to < 60);
  assert.equal((await ask({ query: 'file', path: 'data.jsonl' })).to, 300);
  // A line longer than the room ends in a mark.
  const line = await ask({ query: 'file', path: 'one-line.json' }, 12_000);
  assert.deepEqual([line.from, line.to], [1, 1]);
  assert.match(line.text, /^"{5000,}…$/);
  const listing = await ask({ query: 'file', path: 'many' }, 12_000);
  assert.ok(listing.entries.length > 100);
  assert.equal(listing.entries.length + listing.more, 900);
  assert.equal((await ask({ query: 'file', path: 'many' })).entries.length, 900);
  // The files of a commit get two thirds, and the count tells how many there are.
  const change = await ask({ query: 'commit' }, 12_000);
  assert.ok(change.files.length > 50 && change.files.length < 300);
  assert.ok(JSON.stringify(change.files).length <= 8001);
  assert.equal(change.changedFiles, 300);
  // Clipped rows can still exceed a small room.
  const cut = await ask({ query: 'issue', number: 5 }, 1000);
  assert.match(cut.cut, /^Cut to fit: the first \d+ of \d+ characters of the result\.$/);
  assert.match(cut.result, /^\{"number":5,"title":"Busy"/);
  const issue = await ask({ query: 'issue', number: 5 });
  assert.deepEqual(
    issue.latestComments.map((item: { body: string }) => item.body),
    [98, 99, 100, 101, 102, 103].map((n) => 'comment ' + n),
  );
});

test('finds files by the words in their path', async (t) => {
  const { policy, calls } = fixture(t, {
    '/repos/acme/widgets/git/trees/HEAD': {
      tree: [
        { path: 'apps', type: 'tree' },
        { path: 'apps/posts', type: 'tree' },
        { path: 'apps/posts/morning.py', type: 'blob' },
        { path: 'apps/posts/models.py', type: 'blob' },
        { path: 'README.md', type: 'blob' },
      ],
    },
  });
  const ask = (text?: string) =>
    wire(github(policy, newTrace(), { repo: 'acme/widgets', query: 'paths', text }));
  assert.deepEqual(await ask('Morning posts repo:acme/secrets'), {
    total: 2,
    order: 'most keywords in the path first',
    files: ['apps/posts/morning.py', 'apps/posts/models.py'],
  });
  assert.deepEqual(await ask(), { total: 2, directories: ['apps', 'apps/posts'] });
  assert.equal(calls[0]!.search, '?recursive=1');
});

test('accepts a short list of owner/name repositories', () => {
  assert.deepEqual(parseRepos(' acme/widgets, Octo-Cat/hello.world ,'), [
    'acme/widgets',
    'Octo-Cat/hello.world',
  ]);
  assert.deepEqual(parseRepos(''), []);
  assert.deepEqual(parseRepos(undefined), []);
  for (const raw of ['widgets', 'acme/..', 'acme/a/b', 'https://github.com/acme/widgets', 'a/b c'])
    assert.throws(() => parseRepos(raw), /Invalid GITHUB_REPOS/);
  assert.throws(() => parseRepos(Array(9).fill('a/b').join(',')), /Invalid GITHUB_REPOS/);
});

// A repository that accepts issues. Records every request and answers a write with the stored issue.
function writable(t: TestContext, status: { POST?: number; PATCH?: number } = {}) {
  const audit = new Audit(':memory:', 1);
  const sources = new Sources(':memory:', 'group');
  t.after(() => {
    audit.close();
    sources.close();
  });
  const stored = new Map<number, Record<string, unknown>>([
    [3, { number: 3, title: 'Old title', state: 'open', body: 'Old text' }],
    [4, { number: 4, title: 'A change', state: 'open', pull_request: {} }],
    [5, { number: 5, title: 'Long', state: 'open', body: 'x'.repeat(3001) }],
  ]);
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const transport: Transport = async (req) => {
    assert.equal(req.url.origin, 'https://api.github.com');
    assert.equal(req.url.search, '');
    assert.equal(req.headers?.authorization, 'Bearer synthetic-token');
    const body = req.body && JSON.parse(req.body.toString('utf8'));
    calls.push({ method: req.method, path: req.url.pathname, ...(body ? { body } : {}) });
    const reply = (code: number, value: unknown) => ({
      status: code,
      headers: {},
      body: Buffer.from(JSON.stringify(value)),
    });
    const refused = status[req.method as 'POST' | 'PATCH'];
    if (refused) return reply(refused, { message: 'Refused' });
    const number =
      req.method === 'POST' ? stored.size + 4 : Number(req.url.pathname.split('/').at(-1));
    const old = stored.get(number);
    if (req.method !== 'POST' && !old) return reply(404, { message: 'Not Found' });
    const item = { ...old, ...body, number, html_url: `${home}/issues/${number}` };
    stored.set(number, { state: 'open', ...item });
    return reply(req.method === 'POST' ? 201 : 200, stored.get(number));
  };
  const policy = {
    audit,
    sources,
    transport,
    github: {
      repos: ['acme/widgets', 'acme/tools'],
      token: 'synthetic-token',
      issues: ['acme/widgets'],
    },
  };
  return { policy, sources, calls };
}

test('files one issue for a request, only where the operator allowed it', async (t) => {
  const { policy, sources, calls } = writable(t);
  const trace = newTrace();
  const file = { repo: 'Acme/Widgets', title: 'Login fails', body: 'Steps: tap *Sign in*.' };
  const closed = { ...policy, github: { ...policy.github, issues: undefined } };
  await assert.rejects(changeIssue(closed, trace, file), /issues not enabled/);
  // Readable, but not opened for issues.
  await assert.rejects(
    changeIssue(policy, trace, { ...file, repo: 'acme/tools' }),
    /issues not enabled/,
  );
  await assert.rejects(
    changeIssue({ ...policy, github: undefined }, trace, file),
    /github disabled/,
  );
  for (const change of [
    { repo: 'acme/widgets' },
    { repo: 'acme/widgets', body: 'No title' },
    { repo: 'acme/widgets', title: 'Born closed', state: 'closed' as const },
    { repo: 'acme/widgets', number: 3 },
  ])
    await assert.rejects(changeIssue(policy, trace, change), /invalid operation/);
  assert.equal(calls.length, 0);

  const url = home + '/issues/7';
  assert.deepEqual(await wire(changeIssue(policy, trace, file)), {
    filed: true,
    number: 7,
    title: 'Login fails',
    state: 'open',
    labels: [],
    comments: 0,
    url,
  });
  assert.deepEqual(calls, [
    {
      method: 'POST',
      path: '/repos/acme/widgets/issues',
      body: { title: 'Login fails', body: 'Steps: tap *Sign in*.' },
    },
  ]);
  assert.equal(sources.find(url), 'github ' + trace);

  // The job runs again after a failed send, or the model asks twice: still one issue.
  const again = await wire(changeIssue(policy, trace, { ...file, title: 'Login is broken' }));
  assert.match(again.note, /already filed/);
  assert.deepEqual([again.number, again.title, again.url], [7, 'Login fails', url]);
  assert.deepEqual(
    calls.map((call) => call.method),
    ['POST', 'GET'],
  );
  // Another request files its own.
  assert.equal((await wire(changeIssue(policy, newTrace(), file))).number, 8);
});

test('changes the title, description or state of an issue and nothing else', async (t) => {
  const { policy, sources, calls } = writable(t);
  const trace = newTrace();
  const edit = (change: object) =>
    wire(changeIssue(policy, trace, issueChange.parse({ repo: 'acme/widgets', ...change })));

  const closed = await edit({ number: 3, state: 'closed' });
  assert.deepEqual(
    [closed.changed, closed.state, closed.title],
    [['state'], 'closed', 'Old title'],
  );
  await edit({ number: 3, title: ' New title ', body: 'New text' });
  assert.deepEqual(calls, [
    { method: 'GET', path: '/repos/acme/widgets/issues/3' },
    { method: 'PATCH', path: '/repos/acme/widgets/issues/3', body: { state: 'closed' } },
    { method: 'GET', path: '/repos/acme/widgets/issues/3' },
    {
      method: 'PATCH',
      path: '/repos/acme/widgets/issues/3',
      body: { title: 'New title', body: 'New text' },
    },
  ]);
  assert.equal(sources.find(home + '/issues/3'), 'github ' + trace);

  // Nothing is sent for a pull request, a description a lookup cannot show whole, or a gap.
  assert.match((await edit({ number: 4, title: 'Mine now' })).error, /pull request/);
  assert.match((await edit({ number: 5, body: 'Short' })).error, /too long to rewrite/);
  assert.equal((await edit({ number: 5, title: 'Shorter' })).title, 'Shorter');
  assert.deepEqual(await edit({ number: 99, state: 'closed' }), {
    error: 'No issue 99 in acme/widgets.',
  });
  assert.equal(calls.filter((call) => call.method === 'PATCH').length, 3);

  for (const extra of [
    { labels: ['bug'] },
    { assignees: ['octocat'] },
    { state: 'deleted' },
    { state_reason: 'not_planned' },
    { method: 'DELETE' },
    { path: '/repos/acme/secrets/issues' },
    { title: 'x'.repeat(201) },
    { body: 'x'.repeat(3001) },
  ])
    assert.equal(issueChange.safeParse({ repo: 'a/b', number: 1, ...extra }).success, false);
});

test('issue changes stop at thirty an hour, and a refusal by GitHub is said in words', async (t) => {
  const { policy, sources, calls } = writable(t);
  for (let n = 0; n < 30; n++)
    await changeIssue(policy, newTrace(), { repo: 'acme/widgets', title: 'Issue ' + n });
  const another = { repo: 'acme/widgets', number: 3, state: 'closed' as const };
  await assert.rejects(changeIssue(policy, newTrace(), another), /rate limited/);
  assert.equal(calls.filter((call) => call.method !== 'GET').length, 30);
  // The hour has passed.
  sources.takeIssueChange(Date.now() + 3600_001);

  const readOnly = writable(t, { POST: 403, PATCH: 404 });
  for (const change of [{ title: 'Denied' }, { number: 3, title: 'Denied' }]) {
    const result = await wire(
      changeIssue(readOnly.policy, newTrace(), { repo: 'acme/widgets', ...change }),
    );
    assert.match(result.error, /GitHub refused\. Its token may not be allowed to write issues/);
  }
  assert.equal(readOnly.sources.find(home + '/issues/3'), undefined);
  await assert.rejects(
    changeIssue(writable(t, { POST: 500 }).policy, newTrace(), {
      repo: 'acme/widgets',
      title: 'Down',
    }),
    /GitHub request failed/,
  );
});

test('issue repositories must be among the readable ones', () => {
  const readable = ['acme/widgets', 'Octo-Cat/hello.world'];
  assert.deepEqual(parseIssueRepos(' octo-cat/Hello.World ,', readable), ['Octo-Cat/hello.world']);
  assert.deepEqual(parseIssueRepos('', readable), []);
  assert.deepEqual(parseIssueRepos(undefined, readable), []);
  for (const raw of ['acme/tools', 'widgets', 'acme/widgets,acme/..'])
    assert.throws(() => parseIssueRepos(raw, readable), /Invalid GITHUB_ISSUE_REPOS/);
});

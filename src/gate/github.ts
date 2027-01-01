import { z } from 'zod';
import { defaultRoom } from '../shared/gateway.ts';
import { issueBodyLimit, type GithubRequest, type IssueChange } from '../shared/github.ts';
import { Audit, Denied } from './audit.ts';
import { send, type Transport } from './network.ts';
import { fitting } from './room.ts';
import type { Sources } from './sources.ts';

export type GithubPolicy = {
  audit: Audit;
  sources: Sources;
  /** "issues" names the listed repositories where issues may be filed and edited. */
  github?: { repos: string[]; token: string; issues?: string[] };
  transport?: Transport;
};

const api = 'https://api.github.com';
const text = z.string().nullish();
const user = z.object({ login: z.string().optional() }).nullish();
const people = z.array(z.object({ login: z.string() })).nullish();
const issue = z.object({
  number: z.number(),
  title: z.string(),
  state: z.string(),
  state_reason: text,
  html_url: z.string(),
  user,
  labels: z.array(z.object({ name: z.string() })).default([]),
  assignees: people,
  milestone: z.object({ title: z.string() }).nullish(),
  comments: z.number().default(0),
  created_at: text,
  updated_at: text,
  closed_at: text,
  body: text,
  draft: z.boolean().optional(),
  pull_request: z.object({ merged_at: text }).optional(),
});
const pull = issue.extend({
  merged: z.boolean().optional(),
  merged_at: text,
  mergeable_state: text,
  base: z.object({ ref: z.string() }),
  head: z.object({ ref: z.string(), sha: z.string() }),
  additions: z.number().optional(),
  deletions: z.number().optional(),
  changed_files: z.number().optional(),
  requested_reviewers: people,
});
const comment = z.object({ user, created_at: text, body: text });
const review = z.object({ user, state: text, submitted_at: text, body: text });
const changed = z.object({
  filename: z.string(),
  status: text,
  additions: z.number().default(0),
  deletions: z.number().default(0),
});
const commit = z.object({
  sha: z.string(),
  html_url: z.string(),
  commit: z.object({
    message: z.string(),
    author: z.object({ name: text, date: text }).nullish(),
  }),
  author: user,
  stats: z.object({ additions: z.number(), deletions: z.number() }).optional(),
  files: z.array(changed).optional(),
});
const runs = z.object({
  total_count: z.number(),
  workflow_runs: z.array(
    z.object({
      name: text,
      display_title: text,
      event: text,
      status: text,
      conclusion: text,
      head_branch: text,
      head_sha: z.string(),
      created_at: text,
      html_url: z.string(),
    }),
  ),
});
const entry = z.object({
  type: z.string(),
  name: z.string(),
  path: z.string(),
  size: z.number().default(0),
  html_url: text,
  content: z.string().optional(),
  encoding: z.string().optional(),
});

function clip(value: string | null | undefined, limit: number) {
  const full = value ?? '';
  return full.length <= limit ? full : full.slice(0, limit - 1) + '…';
}

// Plain words only. A colon, a quote or a boolean operator could widen a
// search beyond the repository.
function terms(value = '') {
  return (value.normalize('NFC').match(/[\p{L}\p{N}_][\p{L}\p{N}_.-]*/gu) ?? [])
    .filter((word) => !/^(?:and|or|not)$/i.test(word))
    .slice(0, 8)
    .join(' ');
}

// End a list where its share of the room does and count what was left out, so
// a cut is never silent.
function fit<T>(items: T[], budget: number) {
  let used = 0;
  const end = items.findIndex((item) => (used += JSON.stringify(item).length + 1) > budget);
  return end < 0 ? { kept: items } : { kept: items.slice(0, end), more: items.length - end };
}

function segments(path = '') {
  const parts = path.split('/').filter(Boolean);
  if (parts.some((part) => part === '.' || part === '..' || /[\\\p{C}]/u.test(part)))
    throw new Denied('invalid operation');
  return parts;
}

function fileRow(file: z.infer<typeof changed>) {
  return {
    path: file.filename,
    status: file.status ?? undefined,
    additions: file.additions,
    deletions: file.deletions,
  };
}

type Call = {
  operation: 'github' | 'issue';
  method: 'GET' | 'POST' | 'PATCH';
  path: string;
  params?: Record<string, string | number | undefined>;
  body?: Record<string, string>;
};

// Every request to GitHub goes through here. A read stays inside the
// repository or its search. A write reaches only the repository's issues: POST
// files one and PATCH changes one by number. Nothing is returned for an
// address GitHub does not have, or for a write that it refuses.
async function call<T>(
  policy: GithubPolicy,
  trace: string,
  repo: string,
  { operation, method, path, params = {}, body }: Call,
  schema: z.ZodType<T>,
): Promise<T | undefined> {
  const scope = '/repos/' + repo;
  const url = new URL(api + path);
  for (const [key, value] of Object.entries(params))
    if (value !== undefined) url.searchParams.set(key, String(value));
  return policy.audit.track(
    { trace, operation, provider: 'github', method, url },
    async (progress) => {
      // Check the address as it will be sent, after dot segments resolve.
      const search =
        url.pathname === '/search/issues' &&
        url.searchParams.get('q')?.startsWith('repo:' + repo + ' ');
      const issues = scope + '/issues';
      const allowed =
        method === 'GET'
          ? search || url.pathname === scope || url.pathname.startsWith(scope + '/')
          : method === 'POST'
            ? url.pathname === issues
            : url.pathname.startsWith(issues + '/') &&
              /^[1-9]\d*$/.test(url.pathname.slice(issues.length + 1));
      if (url.origin !== api || !allowed || (method !== 'GET' && url.search))
        throw new Denied('disallowed destination');
      const response = await (policy.transport ?? send)(
        {
          url,
          method,
          headers: {
            authorization: 'Bearer ' + policy.github!.token,
            accept: 'application/vnd.github+json',
            'x-github-api-version': '2022-11-28',
            'user-agent': 'group-agent/0.1',
            ...(body ? { 'content-type': 'application/json' } : {}),
          },
          body: body && Buffer.from(JSON.stringify(body)),
          maxBytes: 4 * 1024 * 1024,
          timeoutMs: 20_000,
        },
        progress,
      );
      // A token that may not write, or a repository without issues.
      const refused = method !== 'GET' && [403, 410].includes(response.status);
      if (response.status === 404 || refused) return undefined;
      if (response.status !== (method === 'POST' ? 201 : 200))
        throw new Error('GitHub request failed');
      return schema.parse(JSON.parse(response.body.toString('utf8')));
    },
  );
}

function repoLinks(policy: GithubPolicy, trace: string, repo: string) {
  const home = 'https://github.com/' + repo.toLowerCase();
  const links = new Set<string>();
  return {
    // Only a link into the repository is passed on. The reply may cite it.
    link(url: string | null | undefined) {
      const lower = url?.toLowerCase();
      if (!url || (lower !== home && !lower!.startsWith(home + '/'))) return;
      links.add(url);
      return url;
    },
    grant() {
      for (const url of links) policy.sources.github(trace, url);
    },
  };
}

type Link = (url: string | null | undefined) => string | undefined;
const issueRow = (item: z.infer<typeof issue>, link: Link) => ({
  number: item.number,
  title: clip(item.title, 200),
  state: item.pull_request?.merged_at ? 'merged' : item.state,
  draft: item.draft || undefined,
  author: item.user?.login,
  labels: item.labels.map((label) => label.name).slice(0, 8),
  assignees: item.assignees?.map((person) => person.login).slice(0, 5),
  comments: item.comments,
  created: item.created_at ?? undefined,
  updated: item.updated_at ?? undefined,
  url: link(item.html_url),
});

// Read-only lookups in the configured repositories. The gate chooses every
// endpoint, sends GET alone and keeps the token. The reply may cite only the
// repository links returned here. "room" is how much JSON the caller can take.
export async function github(
  policy: GithubPolicy,
  trace: string,
  request: GithubRequest,
  room = defaultRoom,
): Promise<unknown> {
  if (!policy.github) throw new Denied('github disabled');
  const repo = policy.github.repos.find(
    (name) => name.toLowerCase() === request.repo.toLowerCase(),
  );
  if (!repo) throw new Denied('repository not configured');
  const scope = '/repos/' + repo;
  const missing = { error: 'Not found in ' + repo + '.' };
  const { link, grant } = repoLinks(policy, trace, repo);
  // What the other fields of a result leave for its list or its text.
  const beside = (fields: object) => room - JSON.stringify(fields).length;

  const get = <T>(
    path: string,
    params: Record<string, string | number | undefined>,
    schema: z.ZodType<T>,
  ) => call(policy, trace, repo, { operation: 'github', method: 'GET', path, params }, schema);

  const commitRow = (item: z.infer<typeof commit>) => ({
    sha: item.sha.slice(0, 10),
    message: clip(item.commit.message, 300),
    author: item.commit.author?.name ?? item.author?.login,
    date: item.commit.author?.date ?? undefined,
    url: link(item.html_url),
  });
  const runRows = (list: z.infer<typeof runs> | undefined) =>
    list?.workflow_runs.map((run) => ({
      workflow: run.name ?? undefined,
      title: clip(run.display_title, 120),
      event: run.event ?? undefined,
      status: run.status ?? undefined,
      conclusion: run.conclusion ?? undefined,
      branch: run.head_branch ?? undefined,
      sha: run.head_sha.slice(0, 10),
      started: run.created_at ?? undefined,
      url: link(run.html_url),
    }));
  // The newest comments are on the last page, which may hold fewer than wanted.
  async function discussion(number: number, count: number, keep: number, limit: number) {
    if (!count) return [];
    const page = async (index: number) =>
      (await get(
        `${scope}/issues/${number}/comments`,
        { per_page: 100, page: index },
        z.array(comment),
      )) ?? [];
    const last = Math.ceil(count / 100);
    const short = last > 1 && count % 100 > 0 && count % 100 < keep;
    const list = [...(short ? await page(last - 1) : []), ...(await page(last))];
    return list.slice(-keep).map((item) => ({
      author: item.user?.login,
      created: item.created_at ?? undefined,
      body: clip(item.body, limit),
    }));
  }
  function numbered() {
    if (request.number === undefined) throw new Denied('invalid operation');
    return request.number;
  }

  async function lookup() {
    switch (request.query) {
      case 'overview': {
        const info = await get(
          scope,
          {},
          z.object({
            full_name: z.string(),
            description: text,
            default_branch: z.string(),
            private: z.boolean().optional(),
            archived: z.boolean().optional(),
            pushed_at: text,
            open_issues_count: z.number().default(0),
            html_url: z.string(),
          }),
        );
        if (!info) return missing;
        // The commits are the answer. A repository without Actions, or a
        // search limit, only removes detail.
        const [commits, ci, open] = await Promise.all([
          get(scope + '/commits', { per_page: 5 }, z.array(commit)),
          get(scope + '/actions/runs', { branch: info.default_branch, per_page: 5 }, runs).catch(
            () => undefined,
          ),
          get(
            '/search/issues',
            { q: `repo:${repo} is:pr is:open`, per_page: 1 },
            z.object({ total_count: z.number() }),
          ).catch(() => undefined),
        ]);
        return {
          repo: info.full_name,
          description: clip(info.description, 300),
          defaultBranch: info.default_branch,
          private: info.private,
          archived: info.archived || undefined,
          lastPush: info.pushed_at ?? undefined,
          // GitHub counts pull requests as open issues.
          openIssues: open && info.open_issues_count - open.total_count,
          openPulls: open?.total_count,
          url: link(info.html_url),
          latestCommits: commits?.map(commitRow),
          ci: runRows(ci),
        };
      }
      case 'issues':
      case 'pulls': {
        const state = request.state ?? 'open';
        const q = [
          'repo:' + repo,
          request.query === 'issues' ? 'is:issue' : 'is:pr',
          state === 'all' ? '' : 'is:' + state,
          terms(request.text),
        ]
          .filter(Boolean)
          .join(' ');
        const found = await get(
          '/search/issues',
          { q, sort: 'updated', order: 'desc', per_page: 20 },
          z.object({ total_count: z.number(), items: z.array(issue) }),
        );
        return (
          found && {
            total: found.total_count,
            state,
            order: 'recently updated first',
            // Whatever the search grammar does, show only this repository's rows.
            items: found.items
              .filter((item) => link(item.html_url))
              .map((item) => issueRow(item, link)),
          }
        );
      }
      case 'issue': {
        const item = await get(`${scope}/issues/${numbered()}`, {}, issue);
        if (!item) return missing;
        return {
          ...issueRow(item, link),
          kind: item.pull_request ? 'pull request' : 'issue',
          reason: item.state_reason ?? undefined,
          milestone: item.milestone?.title,
          closed: item.closed_at ?? undefined,
          body: clip(item.body, issueBodyLimit),
          latestComments: await discussion(item.number, item.comments, 6, 1000),
        };
      }
      case 'pull': {
        const item = await get(`${scope}/pulls/${numbered()}`, {}, pull);
        if (!item) return missing;
        const [reviews, files, ci, comments] = await Promise.all([
          get(`${scope}/pulls/${item.number}/reviews`, { per_page: 100 }, z.array(review)),
          get(`${scope}/pulls/${item.number}/files`, { per_page: 40 }, z.array(changed)),
          get(scope + '/actions/runs', { head_sha: item.head.sha, per_page: 5 }, runs).catch(
            () => undefined,
          ),
          discussion(item.number, item.comments, 4, 600),
        ]);
        const listed = fit((files ?? []).map(fileRow), room / 3);
        return {
          ...issueRow(item, link),
          state: item.merged ? 'merged' : item.state,
          merged: item.merged_at ?? undefined,
          mergeable: item.mergeable_state ?? undefined,
          base: item.base.ref,
          head: item.head.ref,
          additions: item.additions,
          deletions: item.deletions,
          changedFiles: item.changed_files,
          reviewRequested: item.requested_reviewers?.map((person) => person.login),
          body: clip(item.body, 2000),
          files: listed.kept,
          reviews: (reviews ?? []).slice(-6).map((entry) => ({
            author: entry.user?.login,
            state: entry.state ?? undefined,
            submitted: entry.submitted_at ?? undefined,
            body: clip(entry.body, 300) || undefined,
          })),
          ci: runRows(ci),
          latestComments: comments,
        };
      }
      case 'commits': {
        const path = segments(request.path).join('/') || undefined;
        const list = await get(
          scope + '/commits',
          { sha: request.ref, path, per_page: 20 },
          z.array(commit),
        );
        return list
          ? { ref: request.ref ?? 'default branch', commits: list.map(commitRow) }
          : missing;
      }
      case 'commit': {
        const item = await get(`${scope}/commits/${request.ref ?? 'HEAD'}`, {}, commit);
        if (!item) return missing;
        return {
          ...commitRow(item),
          message: clip(item.commit.message, 2000),
          additions: item.stats?.additions,
          deletions: item.stats?.deletions,
          changedFiles: item.files?.length,
          files: fit((item.files ?? []).map(fileRow), (room * 2) / 3).kept,
        };
      }
      case 'branches': {
        const list = await get(
          scope + '/branches',
          { per_page: 100 },
          z.array(
            z.object({
              name: z.string(),
              protected: z.boolean().optional(),
              commit: z.object({ sha: z.string() }),
            }),
          ),
        );
        return list
          ? list.map((branch) => ({
              name: branch.name,
              protected: branch.protected || undefined,
              sha: branch.commit.sha.slice(0, 10),
            }))
          : missing;
      }
      case 'runs': {
        const list = await get(
          scope + '/actions/runs',
          { branch: request.ref, per_page: 10 },
          runs,
        );
        return list ? { total: list.total_count, runs: runRows(list) } : missing;
      }
      case 'file': {
        const path = segments(request.path);
        const found = await get(
          scope + '/contents' + path.map((part) => '/' + encodeURIComponent(part)).join(''),
          { ref: request.ref },
          z.union([z.array(entry), entry]),
        );
        if (!found) return missing;
        if (Array.isArray(found)) {
          const about = { path: path.join('/') || '/' };
          const entries = fit(
            found.map((item) => ({
              name: item.name,
              type: item.type,
              size: item.type === 'file' ? item.size : undefined,
            })),
            beside({ ...about, entries: [], more: found.length }),
          );
          return { ...about, entries: entries.kept, more: entries.more };
        }
        const about = { path: found.path, size: found.size, url: link(found.html_url) };
        if (found.type !== 'file') return { ...about, type: found.type };
        // GitHub omits the content of a file above 1 MB.
        if (found.size && (!found.content || found.encoding !== 'base64'))
          return { ...about, error: 'Too large to read.' };
        const bytes = Buffer.from(found.content ?? '', 'base64');
        if (bytes.includes(0)) return { ...about, error: 'Not a text file.' };
        const lines = bytes.toString('utf8').split('\n');
        const from = Math.min(request.line ?? 1, lines.length);
        const page = { ...about, lines: lines.length, from, to: lines.length, text: '' };
        const budget = beside(page);
        // Count the text as the core will receive it, escaped, so the lines
        // reported here are the lines the reader gets.
        const cost = (index: number) => JSON.stringify(lines[index]).length;
        let to = from;
        let size = cost(from - 1);
        while (to < lines.length && size + cost(to) <= budget) size += cost(to++);
        const text = lines.slice(from - 1, to).join('\n');
        // Only a single line can be longer than the room.
        const end = fitting(text, budget);
        return { ...page, to, text: end < text.length ? text.slice(0, end) + '…' : text };
      }
      case 'paths': {
        const listing = await get(
          `${scope}/git/trees/${request.ref ?? 'HEAD'}`,
          { recursive: 1 },
          z.object({
            tree: z.array(z.object({ path: z.string(), type: z.string() })),
            truncated: z.boolean().optional(),
          }),
        );
        if (!listing) return missing;
        const partial = listing.truncated
          ? 'GitHub returned only part of a large tree.'
          : undefined;
        const words = terms(request.text).toLowerCase().split(' ').filter(Boolean);
        // Without keywords, the directories show where to look.
        if (!words.length) {
          const all = listing.tree.filter((item) => item.type === 'tree').map((item) => item.path);
          const about = { total: all.length, partial };
          return { ...about, directories: fit(all, beside({ ...about, directories: [] })).kept };
        }
        const hits = (path: string) => words.filter((word) => path.includes(word)).length;
        const files = listing.tree
          .filter((item) => item.type === 'blob')
          .map((item) => ({ path: item.path, score: hits(item.path.toLowerCase()) }))
          .filter((item) => item.score)
          .sort((a, b) => b.score - a.score);
        const about = { total: files.length, order: 'most keywords in the path first', partial };
        const paths = files.map((item) => item.path);
        return { ...about, files: fit(paths, beside({ ...about, files: [] })).kept };
      }
    }
  }

  const result = (await lookup()) ?? missing;
  grant();
  // Rows that are clipped one by one can still add up to more than a small room.
  const json = JSON.stringify(result);
  if (json.length <= room) return result;
  const end = fitting(json, room - 200);
  return {
    cut: `Cut to fit: the first ${end} of ${json.length} characters of the result.`,
    result: json.slice(0, end),
  };
}

// The agent's only writes. It files an issue, or changes the title, the
// description or the state of one, in a repository that the operator opened
// for this. The gate chooses both endpoints and sends nothing but those fields.
export async function changeIssue(
  policy: GithubPolicy,
  trace: string,
  change: IssueChange,
): Promise<unknown> {
  if (!policy.github) throw new Denied('github disabled');
  const repo = policy.github.issues?.find(
    (name) => name.toLowerCase() === change.repo.toLowerCase(),
  );
  if (!repo) throw new Denied('issues not enabled');
  const { number, title, body, state } = change;
  const edit = { title, body, state };
  if (number === undefined ? !title || state : !Object.values(edit).some((x) => x !== undefined))
    throw new Denied('invalid operation');
  const path = '/repos/' + repo + '/issues';
  const { link, grant } = repoLinks(policy, trace, repo);
  const refusal = {
    error: `GitHub refused. Its token may not be allowed to write issues in ${repo}, or the repository has issues switched off.`,
  };
  const read = (n: number) =>
    call(policy, trace, repo, { operation: 'issue', method: 'GET', path: `${path}/${n}` }, issue);
  const write = (method: 'POST' | 'PATCH', to: string, fields: Record<string, string>) => {
    policy.sources.takeIssueChange();
    return call(policy, trace, repo, { operation: 'issue', method, path: to, body: fields }, issue);
  };
  const fields = Object.fromEntries(
    Object.entries(edit).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );

  async function apply() {
    if (number === undefined) {
      const earlier = policy.sources.filed(trace, repo!);
      const before = earlier === undefined ? undefined : await read(earlier);
      if (before)
        return {
          note: 'This request has already filed this issue. One message files one issue in a repository.',
          ...issueRow(before, link),
        };
      const made = await write('POST', path, fields);
      if (!made) return refusal;
      policy.sources.file(trace, repo!, made.number);
      return { filed: true, ...issueRow(made, link) };
    }
    const current = await read(number);
    if (!current) return { error: `No issue ${number} in ${repo}.` };
    if (current.pull_request)
      return { error: `Number ${number} is a pull request. Only issues can be changed.` };
    // A lookup shows only the start of a longer description, so a rewrite would lose the rest.
    if (body !== undefined && (current.body ?? '').length > issueBodyLimit)
      return {
        error: `The description of issue ${number} is too long to rewrite here. Its title and state can still be changed.`,
      };
    const changed = await write('PATCH', `${path}/${number}`, fields);
    return changed ? { changed: Object.keys(fields), ...issueRow(changed, link) } : refusal;
  }

  const result = await apply();
  grant();
  return result;
}

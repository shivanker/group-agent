import { z } from 'zod';

/** How much of an issue's description a lookup shows, and the most the agent may write. */
export const issueBodyLimit = 3000;

const repository = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

/** Where this project is published. Listed in GITHUB_REPOS, it lets the agent read how it works. */
export const sourceRepo = 'shivanker/group-agent';

/** GITHUB_REPOS holds comma-separated owner/name repositories. Blank disables lookups. */
export function parseRepos(raw = '', setting = 'GITHUB_REPOS'): string[] {
  const repos = raw
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  if (repos.length > 8 || repos.some((name) => !repository.test(name)))
    throw new Error('Invalid ' + setting);
  return repos;
}

/**
 * GITHUB_ISSUE_REPOS names the repositories where the agent may file and edit issues. Each
 * must be one of the readable ones, and is returned as GITHUB_REPOS spells it. Blank keeps
 * the agent read-only.
 */
export function parseIssueRepos(raw: string | undefined, readable: string[]): string[] {
  const setting = 'GITHUB_ISSUE_REPOS';
  return parseRepos(raw, setting).map((name) => {
    const listed = readable.find((repo) => repo.toLowerCase() === name.toLowerCase());
    if (!listed) throw new Error('Invalid ' + setting);
    return listed;
  });
}

// One fixed, read-only lookup. The gate maps it to GitHub REST requests. The
// caller never supplies an endpoint, a method or a search qualifier.
export const githubRequest = z.strictObject({
  repo: z.string().min(3).max(140),
  query: z.enum([
    'overview',
    'issues',
    'pulls',
    'issue',
    'pull',
    'commits',
    'commit',
    'branches',
    'runs',
    'file',
    'paths',
  ]),
  number: z.number().int().min(1).max(1_000_000_000).optional(),
  state: z.enum(['open', 'closed', 'all']).optional(),
  ref: z
    .string()
    .regex(/^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/)
    .optional(),
  path: z.string().max(400).optional(),
  text: z.string().max(200).optional(),
  line: z.number().int().min(1).max(10_000_000).optional(),
});
export type GithubRequest = z.infer<typeof githubRequest>;

// One fixed change to the issues of a repository that accepts them. Without a
// number it files a new issue, which needs a title. With one it changes the
// title, description or state of that issue.
export const issueChange = z.strictObject({
  repo: githubRequest.shape.repo,
  number: githubRequest.shape.number,
  title: z.string().trim().min(1).max(200).optional(),
  body: z.string().trim().max(issueBodyLimit).optional(),
  state: z.enum(['open', 'closed']).optional(),
});
export type IssueChange = z.infer<typeof issueChange>;

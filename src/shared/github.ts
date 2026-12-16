import { z } from 'zod';

const repository = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

/** Where this project is published. Listed in GITHUB_REPOS, it lets the agent read how it works. */
export const sourceRepo = 'shivanker/group-agent';

/** GITHUB_REPOS holds comma-separated owner/name repositories. Blank disables lookups. */
export function parseRepos(raw = ''): string[] {
  const repos = raw
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  if (repos.length > 8 || repos.some((name) => !repository.test(name)))
    throw new Error('Invalid GITHUB_REPOS');
  return repos;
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

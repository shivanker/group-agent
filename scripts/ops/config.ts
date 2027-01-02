// Host-side configuration and readiness checks. Keep this runnable from a fresh
// checkout without npm ci. Messages name settings and paths, never their values.
import { lstatSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { OperatorError } from './args.ts';
import {
  persistent,
  ipc,
  modeOf,
  optionalKeys,
  providers,
  safeAbsolute,
  serviceSecrets,
  type Mode,
} from './layout.ts';

export type { Mode };

// Compose substitutes these for blank or missing settings.
const defaults: Record<string, string> = {
  SMART_PROVIDER: 'openai',
  QUICK_PROVIDER: 'openai',
  SMART_MODEL: 'latest',
  QUICK_MODEL: 'latest',
  TRANSCRIPTION_MODEL: 'gpt-transcribe',
  EMBEDDING_MODEL: 'text-embedding-3-small',
  DIRECT_TAGS_ONLY: 'false',
  READ_PAGES: 'true',
  WEB_SEARCH: 'false',
  FETCH_IMPORTED_LINKS: 'false',
  SCHEDULES: 'false',
  CALLS: 'false',
  AGENT_REQUESTS: 'false',
  ANSWER_AGENTS: 'false',
  TIMEZONE: 'UTC',
  MAX_MEDIA_MB: '32',
  AUDIT_DAYS: '30',
  DAILY_BUDGET_USD: '20',
};
// An issue for a missing, redirected, linked, foreign or non-private path.
export function checkPrivate(path: string, kind: 'directory' | 'file'): string | undefined {
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return `Missing ${path}. Run setup for this instance.`;
    const shape = kind === 'directory' ? stat.isDirectory() : stat.isFile() && stat.nlink === 1;
    if (shape && stat.uid === process.getuid?.() && !(stat.mode & 0o077)) return;
  } catch {
    return `Cannot inspect ${path}. Check its parent directory permissions.`;
  }
  return `Unsafe ${path}. Use a private ${kind} owned by the current user. Rerun setup to repair permissions.`;
}

function read(path: string) {
  try {
    return readFileSync(path, 'utf8').trim();
  } catch {
    return '';
  }
}

function validOrigin(value: string) {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      url.origin === value &&
      /^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(url.hostname)
    );
  } catch {
    return false;
  }
}

/** Reads .env.<instance> from the working directory and keeps only settings named in .env.example. */
export function readConfig(instance: string): Record<string, string> {
  const uid = process.getuid?.(),
    gid = process.getgid?.();
  if (!uid || !gid) throw new OperatorError('Use an unprivileged Linux user with Docker access.');
  const mode = modeOf(instance);
  const file = '.env.' + instance;
  const issue = checkPrivate(file, 'file');
  if (issue) throw new OperatorError(issue);
  let env: NodeJS.Dict<string>, known: string[];
  try {
    env = parseEnv(readFileSync(file, 'utf8'));
    known = Object.keys(parseEnv(readFileSync('.env.example', 'utf8')));
  } catch {
    throw new OperatorError(
      `Cannot read ${file} or .env.example. Run this from the project directory.`,
    );
  }
  const expect = (ok: boolean, message: string) => {
    if (!ok) throw new OperatorError(`${file}: ${message}`);
  };
  expect(env.MODE === mode, `set MODE=${mode}.`);
  env.WHATSAPP_TRANSPORT ??= 'baileys';
  expect(
    env.WHATSAPP_TRANSPORT === 'baileys' || (mode === 'live' && env.WHATSAPP_TRANSPORT === 'gowa'),
    mode === 'live'
      ? 'set WHATSAPP_TRANSPORT to baileys or gowa.'
      : 'set WHATSAPP_TRANSPORT to baileys. GOWA is live only.',
  );
  const network = mode === 'live' ? 'bridge' : 'none';
  expect(env.GATE_NETWORK === network, `set GATE_NETWORK=${network}.`);
  expect(env.RUN_AS === `${uid}:${gid}`, `set RUN_AS to the current user's ${uid}:${gid}.`);
  const port = env.VIEWER_PORT ?? '';
  expect(
    /^\d+$/.test(port) && +port >= 1024 && +port <= 65535,
    'set VIEWER_PORT to a port from 1024 to 65535.',
  );
  expect(
    !env.GOWA_ENV_FILE || safeAbsolute(env.GOWA_ENV_FILE),
    'GOWA_ENV_FILE must be blank or an absolute path of letters, digits, dots, dashes and underscores.',
  );
  expect(
    !env.VIEWER_SERVE_ORIGIN || validOrigin(env.VIEWER_SERVE_ORIGIN),
    'VIEWER_SERVE_ORIGIN must be blank or one exact https://machine.tailnet.ts.net origin, with an optional port and no trailing slash.',
  );
  return Object.fromEntries(
    known.flatMap((key) => (env[key] === undefined ? [] : [[key, env[key]]])),
  );
}

/** Lists what must be fixed before starting services, as actionable messages. */
export function readiness(instance: string, config: Record<string, string>): string[] {
  const mode = modeOf(instance);
  const file = '.env.' + instance;
  const get = (key: string) => config[key] || defaults[key] || '';
  const issues: string[] = [];
  const add = (issue: string | undefined) => issue && issues.push(issue);

  if (mode === 'live') {
    const group = config.GROUP_ID ?? '';
    // A direct chat is named by the other person's phone JID, and only GOWA serves one.
    const direct = /^\d+@s\.whatsapp\.net$/.test(group);
    if (!group)
      add(
        `Set GROUP_ID in ${file} to the exact numeric WhatsApp group JID, such as 123456789@g.us.`,
      );
    else if (group.length > 256 || !(direct || /^\d+(?:-\d+)?@g\.us$/.test(group)))
      add(
        `GROUP_ID in ${file} must be a numeric group JID such as 123456789@g.us or 123-456@g.us, or for a direct chat the person's JID such as 447700900123@s.whatsapp.net.`,
      );
    else if (direct && (get('WHATSAPP_TRANSPORT') !== 'gowa' || group === config.GOWA_SELF_JID))
      add(
        `A direct chat in GROUP_ID needs WHATSAPP_TRANSPORT=gowa in ${file}, and must not be the agent's own number.`,
      );
    // The person can name the chat by the account's LID when they delete a message.
    else if (direct && !/^\d+@lid$/.test(config.GOWA_SELF_LID ?? ''))
      add(`A direct chat needs GOWA_SELF_LID in ${file}: the agent's own LID, such as 123@lid.`);
  }
  for (const key of [
    'DIRECT_TAGS_ONLY',
    'READ_PAGES',
    'WEB_SEARCH',
    'FETCH_IMPORTED_LINKS',
    'SCHEDULES',
    'CALLS',
    'AGENT_REQUESTS',
    'ANSWER_AGENTS',
  ])
    if (!['true', 'false'].includes(get(key))) add(`Set ${key} in ${file} to true or false.`);
  // These talk to the router, which takes the place of GOWA only with a credential file of its own.
  for (const key of ['CALLS', 'AGENT_REQUESTS', 'ANSWER_AGENTS'])
    if (get(key) === 'true' && (get('WHATSAPP_TRANSPORT') !== 'gowa' || !config.GOWA_ENV_FILE))
      add(
        `${key}=true in ${file} needs WHATSAPP_TRANSPORT=gowa and GOWA_ENV_FILE naming this agent's router credentials, with GOWA_PORT set to the router's port.`,
      );
  // Mirrors validZone in src/shared/schedule.ts.
  try {
    if (!/^[A-Za-z0-9_+/-]{1,64}$/.test(get('TIMEZONE'))) throw new Error();
    new Intl.DateTimeFormat('en-US', { timeZone: get('TIMEZONE') });
  } catch {
    add(`Set TIMEZONE in ${file} to an IANA time zone such as Europe/Berlin, or to UTC.`);
  }
  for (const key of ['SMART_PROVIDER', 'QUICK_PROVIDER'])
    if (!providers.includes(get(key))) add(`Set ${key} in ${file} to openai or anthropic.`);
  for (const key of ['SMART_MODEL', 'QUICK_MODEL', 'TRANSCRIPTION_MODEL', 'EMBEDDING_MODEL'])
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(get(key)))
      add(`${key} in ${file} must be a model ID of letters, digits, dots, underscores and dashes.`);
  // Mirrors parseRepos and parseIssueRepos in src/shared/github.ts, which need installed dependencies.
  const list = (key: string) =>
    (config[key] ?? '')
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean);
  const named = (names: string[]) =>
    names.length <= 8 &&
    names.every((name) =>
      /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/.test(name),
    );
  const repos = list('GITHUB_REPOS');
  if (!named(repos))
    add(
      `GITHUB_REPOS in ${file} must be blank or up to eight owner/name repositories separated by commas.`,
    );
  const readable = new Set(repos.map((name) => name.toLowerCase()));
  const writable = list('GITHUB_ISSUE_REPOS');
  if (!named(writable) || !writable.every((name) => readable.has(name.toLowerCase())))
    add(
      `GITHUB_ISSUE_REPOS in ${file} must be blank or name repositories that GITHUB_REPOS lists, separated by commas.`,
    );
  // Mirrors parsePermitUrl and permitKey in src/shared/permit.ts.
  const permit = config.TOOL_PERMIT_URL ?? '';
  if (
    permit &&
    !/^https:\/\/[a-z0-9][a-z0-9.-]*\.[a-z]{2,}\/mcp\/[a-z][a-z0-9-]{0,31}$/.test(permit)
  )
    add(
      `TOOL_PERMIT_URL in ${file} must be blank or one address such as https://permit.example.com/mcp/home.`,
    );
  // Mirrors mediaLimit in src/runtime/adapter.ts.
  const media = get('MAX_MEDIA_MB');
  if (!/^\d+$/.test(media) || +media < 1 || +media > 56)
    add(`Set MAX_MEDIA_MB in ${file} to a whole number of MiB from 1 to 56.`);
  const days = get('AUDIT_DAYS');
  if (!/^\d+$/.test(days) || +days < 1 || +days > 3650)
    add(`Set AUDIT_DAYS in ${file} to a whole number of days from 1 to 3650.`);
  // Mirrors parseBudget in src/shared/presets.ts.
  const budget = get('DAILY_BUDGET_USD');
  if (!/^\d+(?:\.\d+)?$/.test(budget) || +budget > 1000)
    add(`Set DAILY_BUDGET_USD in ${file} to US dollars from 0 to 1000, where 0 means no cap.`);

  // Mirrors the gate's startup check, so a missing key is reported before Docker runs.
  const required = new Set([get('SMART_PROVIDER'), get('QUICK_PROVIDER')]);
  if (get('TRANSCRIPTION_MODEL') !== 'off' || get('EMBEDDING_MODEL') !== 'off')
    required.add('openai');

  // Children of a missing or unsafe parent would only repeat its issue.
  const parents = (base: string) => {
    const found = [base, `${base}/${instance}`].map((path) => checkPrivate(path, 'directory'));
    found.forEach(add);
    return !found.some(Boolean);
  };
  if (parents('data'))
    for (const dir of [...persistent, ...ipc])
      add(checkPrivate(`data/${instance}/${dir}`, 'directory'));
  if (parents('secrets')) {
    const seen = new Set<string>();
    for (const name of serviceSecrets) {
      const path = `secrets/${instance}/${name}`;
      const issue = checkPrivate(path, 'file');
      if (issue) {
        add(issue);
        continue;
      }
      const key = read(path);
      if (!/^[a-f0-9]{64}$/.test(key))
        add(
          `${path} must hold one 64-character lowercase hex secret. Restore it from a backup. Setup preserves existing secrets.`,
        );
      else if (seen.has(key))
        add(`${path} must have a distinct service secret. Restore the original from a backup.`);
      seen.add(key);
    }
    for (const name of providers) {
      const path = `secrets/${instance}/${name}`;
      add(
        checkPrivate(path, 'file') ??
          (mode === 'live' && required.has(name) && !read(path)
            ? `Put the ${name} API key alone on one line in ${path}, or change the provider and model settings in ${file} so ${name} is unused.`
            : undefined),
      );
    }
    const missing: Record<string, (path: string) => string | false> = {
      github: (path) =>
        repos.length > 0 &&
        !read(path) &&
        `Put a GitHub token that can read the GITHUB_REPOS repositories alone on one line in ${path}, or clear GITHUB_REPOS in ${file}.`,
      'tool-permit': (path) =>
        !!permit &&
        !/^tpk_[A-Za-z0-9_-]{43}$/.test(read(path)) &&
        `Put the agent key from tool-permit, which starts with tpk_, alone on one line in ${path}, or clear TOOL_PERMIT_URL in ${file}.`,
    };
    for (const name of optionalKeys) {
      const path = `secrets/${instance}/${name}`;
      add(checkPrivate(path, 'file') ?? ((mode === 'live' && missing[name]?.(path)) || undefined));
    }
  }
  return issues;
}

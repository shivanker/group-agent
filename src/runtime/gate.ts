import { readFileSync } from 'node:fs';
import { parseIssueRepos, parseRepos } from '../shared/github.ts';
import { parsePermitUrl, permitKey } from '../shared/permit.ts';
import { parseBudget, resolvePresets } from '../shared/presets.ts';
import { listenLocal } from '../shared/rpc.ts';
import { Audit } from '../gate/audit.ts';
import { webUrl } from '../gate/network.ts';
import { Sources } from '../gate/sources.ts';
import { providers, validateKeys } from '../gate/providers.ts';
import { offlineModels, offlineResolve, offlineTransport } from '../gate/offline.ts';
import { gateServers } from '../gate/server.ts';
import { demo, endpoint, flag, group, onShutdown, readSecret, run } from './common.ts';

run(async () => {
  const adapter = endpoint('gate-adapter'),
    core = endpoint('gate-core');
  const presets = resolvePresets(process.env);
  const dailyBudget = parseBudget(process.env.DAILY_BUDGET_USD);
  const keys = demo
    ? {}
    : {
        openai: readFileSync('/run/secrets/openai', 'utf8').trim(),
        anthropic: readFileSync('/run/secrets/anthropic', 'utf8').trim(),
      };
  if (!demo) {
    try {
      validateKeys(presets, keys);
    } catch (error) {
      console.error((error as Error).message);
      throw error;
    }
  }
  const repos = demo ? [] : parseRepos(process.env.GITHUB_REPOS);
  const issues = parseIssueRepos(demo ? '' : process.env.GITHUB_ISSUE_REPOS, repos);
  const token = repos.length ? readFileSync('/run/secrets/github', 'utf8').trim() : '';
  if (repos.length && !token) {
    console.error('Missing GitHub token');
    throw new Error('GitHub token');
  }
  const permitUrl = demo ? undefined : parsePermitUrl(process.env.TOOL_PERMIT_URL);
  const agentKey = permitUrl ? readFileSync('/run/secrets/tool-permit', 'utf8').trim() : '';
  if (permitUrl && !permitKey.test(agentKey)) {
    console.error('Missing or invalid tool-permit agent key');
    throw new Error('tool-permit key');
  }
  const sources = new Sources('/state/sources.sqlite', group);
  const budget = dailyBudget ? { usd: dailyBudget, sources } : undefined;
  const audit = new Audit('/audit/requests.sqlite', Number(process.env.AUDIT_DAYS ?? 30));
  const prune = setInterval(() => audit.prune(), 3600_000);
  const servers = gateServers({
    audit,
    sources,
    models: (trace) =>
      demo ? offlineModels(audit, trace) : providers({ audit, presets, keys, budget }, trace),
    search: !demo && flag('WEB_SEARCH'),
    github: repos.length ? { repos, token, issues } : undefined,
    permit: permitUrl ? { url: webUrl(permitUrl), key: agentKey } : undefined,
    pages: flag('READ_PAGES'),
    fetchImportedLinks: flag('FETCH_IMPORTED_LINKS'),
    transport: demo ? offlineTransport : undefined,
    resolveReply: demo ? offlineResolve : undefined,
    coreToken: core.token,
    adapterToken: adapter.token,
    importToken: readSecret('import'),
    tunnels: !demo && process.env.WHATSAPP_TRANSPORT !== 'gowa',
  });
  await listenLocal(servers.core, core.socketPath);
  await listenLocal(servers.adapter, adapter.socketPath);
  console.info(
    demo
      ? 'Offline demo. Only synthetic responses are enabled.'
      : JSON.stringify({
          models: presets,
          dailyBudget,
          github: repos,
          issues,
          toolPermit: !!permitUrl,
        }),
  );
  onShutdown(() => {
    clearInterval(prune);
    servers.core.close();
    servers.adapter.close();
    sources.close();
    audit.close();
  });
});

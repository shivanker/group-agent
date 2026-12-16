import { readFileSync } from 'node:fs';
import { resolvePresets } from '../shared/presets.ts';
import { listenLocal } from '../shared/rpc.ts';
import { Audit } from '../gate/audit.ts';
import { Sources } from '../gate/sources.ts';
import { providers, validateKeys } from '../gate/providers.ts';
import { offlineModels, offlineResolve, offlineTransport } from '../gate/offline.ts';
import { gateServers } from '../gate/server.ts';
import { demo, endpoint, flag, group, onShutdown, readSecret, run } from './common.ts';

run(async () => {
  const preview = flag('PLAYGROUND_ONLY');
  // Bound provider access even if the foreground launcher is killed.
  if (preview) setTimeout(() => process.kill(process.pid, 'SIGTERM'), 32 * 60_000).unref();
  const adapter = preview ? undefined : endpoint('gate-adapter'),
    core = endpoint('gate-core');
  const presets = resolvePresets(process.env);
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
  const sources = new Sources(preview ? ':memory:' : '/state/sources.sqlite', group);
  const audit = new Audit(
    '/audit/requests.sqlite',
    Number(process.env.AUDIT_DAYS ?? 30),
    preview ? 'playground' : 'core',
  );
  const prune = setInterval(() => audit.prune(), 3600_000);
  const servers = gateServers({
    audit,
    sources,
    models: (trace) =>
      demo ? offlineModels(audit, trace) : providers({ audit, presets, keys }, trace),
    search: !preview && !demo && flag('WEB_SEARCH'),
    pages: !preview && flag('READ_PAGES'),
    fetchImportedLinks: flag('FETCH_IMPORTED_LINKS'),
    transport: demo ? offlineTransport : undefined,
    resolveReply: demo ? offlineResolve : undefined,
    coreToken: core.token,
    adapterToken: adapter?.token ?? '',
    importToken: preview ? '' : readSecret('import'),
    tunnels: !preview && !demo && process.env.WHATSAPP_TRANSPORT !== 'gowa',
  });
  await listenLocal(servers.core, core.socketPath);
  if (adapter) await listenLocal(servers.adapter, adapter.socketPath);
  console.info(
    demo
      ? 'Offline demo. Only synthetic responses are enabled.'
      : JSON.stringify({ models: presets }),
  );
  onShutdown(() => {
    clearInterval(prune);
    servers.core.close();
    if (adapter) servers.adapter.close();
    sources.close();
    audit.close();
  });
});

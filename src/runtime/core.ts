import { answerAsked } from '../core/asked.ts';
import { Memory } from '../core/memory/index.ts';
import { importSpool } from '../core/media/spool.ts';
import { coreServer } from '../core/server.ts';
import { voiceBrief } from '../core/voice.ts';
import { runWorkers } from '../core/worker.ts';
import { remoteGate } from '../shared/gateway.ts';
import { parseIssueRepos, parseRepos } from '../shared/github.ts';
import { parsePermitUrl } from '../shared/permit.ts';
import { validZone } from '../shared/schedule.ts';
import { operatorToken } from '../shared/operator.ts';
import { nativeVideoLimit, resolvePresets } from '../shared/presets.ts';
import { listenLocal } from '../shared/rpc.ts';
import { adapterClient, mediaLimit } from './adapter.ts';
import { demo, endpoint, flag, group, onShutdown, readSecret, run } from './common.ts';

run(async () => {
  const config = resolvePresets(process.env);
  const directTagsOnly = flag('DIRECT_TAGS_ONLY');
  const timezone = process.env.TIMEZONE || 'UTC';
  if (!validZone(timezone)) throw new Error('Invalid time zone');
  const github = demo ? [] : parseRepos(process.env.GITHUB_REPOS);
  const features = {
    embeddings: !directTagsOnly && config.embedding !== null,
    transcription: config.transcription !== null,
    pages: !directTagsOnly && flag('READ_PAGES'),
    webSearch: !directTagsOnly && flag('WEB_SEARCH'),
    github,
    issues: parseIssueRepos(demo ? '' : process.env.GITHUB_ISSUE_REPOS, github),
    // A planned run reads the group again when nobody tagged, which direct tags only rules out.
    schedules: !directTagsOnly && flag('SCHEDULES') ? { timezone } : undefined,
    // An outcome is posted when nobody tagged, and the gate holds the key. Only its switch is here.
    api: !demo && !directTagsOnly && !!parsePermitUrl(process.env.TOOL_PERMIT_URL),
    // Both pass through the adapter to the router, which decides who is rung and who is asked.
    // An answer from another agent is posted when nobody tagged, as an API outcome is.
    calls: !demo && flag('CALLS'),
    agents: !demo && !directTagsOnly && flag('AGENT_REQUESTS'),
    nativeVideoMaxBytes: nativeVideoLimit(config),
  };
  // Other agents may ask what this chat knows. The answer writes nothing here.
  const answerAgents = !demo && flag('ANSWER_AGENTS');
  const gate = endpoint('gate-core'),
    core = endpoint('core');
  const memory = new Memory({
    dataDir: '/state',
    groupId: group,
    directTagsOnly,
    embeddings: features.embeddings,
    transcription: features.transcription,
    embeddingModel: demo ? 'offline' : (config.embedding ?? undefined),
    fetchImportedLinks: flag('FETCH_IMPORTED_LINKS'),
    pages: features.pages,
    schedules: !!features.schedules,
  });
  const spool = importSpool('/state/import-media');
  const server = coreServer(
    memory,
    group,
    core.token,
    readSecret('import'),
    readSecret('members'),
    operatorToken(readSecret('operator'), group),
    {
      gate: (trace) => remoteGate(gate, trace),
      spool,
      ...(answerAgents && {
        ask: (from: string, question: string, trace: string) =>
          answerAsked(memory, remoteGate(gate, trace), features, group, from, question),
      }),
      ...(features.calls && {
        brief: (reason: string | null) => voiceBrief(memory, group, reason, timezone),
      }),
    },
  );
  await listenLocal(server, core.socketPath);
  const stop = new AbortController();
  const workers = runWorkers(
    {
      memory,
      features,
      gate: (trace) => remoteGate(gate, trace),
      adapter: adapterClient(endpoint('adapter'), mediaLimit(process.env.MAX_MEDIA_MB)),
      spool,
    },
    stop.signal,
  );
  onShutdown(async () => {
    stop.abort();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await workers;
    memory.close();
  });
  console.info(
    directTagsOnly
      ? 'Group memory ready. Only live direct tags can receive replies.'
      : 'Group memory ready. Live direct tags receive replies, and so can a reply to the agent.',
    features.schedules ? 'Members can plan later messages, with times in ' + timezone + '.' : '',
    features.issues.length ? 'Members can have GitHub issues filed and edited.' : '',
    features.api ? 'Members can ask for API requests through tool-permit.' : '',
    features.calls ? 'The agent can ask for voice calls.' : '',
    features.agents ? 'Members can have the agent ask other agents or hand them tasks.' : '',
    answerAgents ? 'Other agents can ask what this chat knows.' : '',
  );
  await workers;
});

import { z } from 'zod';
import { maxOutgoing } from '../shared/adapter.ts';
import { operation, traceId } from '../shared/gateway.ts';
import type { ModelClient } from '../shared/models.ts';
import { postSchema } from '../shared/provenance.ts';
import { RpcError, rpcServer } from '../shared/rpc.ts';
import { Denied } from './audit.ts';
import { changeIssue, github, type GithubPolicy } from './github.ts';
import { checkReply, readPage, type WebPolicy } from './pages.ts';
import { apiConnections, checkApi, requestApi, type PermitPolicy } from './permit.ts';
import { searchWeb } from './search.ts';
import { attachTunnel } from './tunnel.ts';

export type GateConfig = WebPolicy & {
  github?: GithubPolicy['github'];
  permit?: PermitPolicy['permit'];
  models: (trace: string) => ModelClient;
  coreToken: string;
  adapterToken: string;
  importToken: string;
  fetchImportedLinks: boolean;
  tunnels?: boolean;
};

function decode(data: string) {
  const bytes = Buffer.from(data, 'base64');
  if (bytes.toString('base64') !== data) throw new RpcError(400);
  return bytes;
}

async function execute(config: GateConfig, args: z.infer<typeof operation>) {
  const models = config.models(args.trace);
  switch (args.op) {
    case 'page':
      return readPage(config, args.trace, args.url);
    case 'search':
      return searchWeb(config, args.trace, args.terms);
    case 'github': {
      const { op: _op, trace, room, ...request } = args;
      return github(config, trace, request, room);
    }
    case 'issue': {
      const { op: _op, trace, ...change } = args;
      return changeIssue(config, trace, change);
    }
    case 'api-list':
      return apiConnections(config, args.trace);
    case 'api': {
      const { op: _op, trace, room, ...request } = args;
      return requestApi(config, trace, request, room);
    }
    case 'api-check': {
      const { op: _op, trace, room, ...check } = args;
      return checkApi(config, trace, check, room);
    }
    case 'complete':
      return models.complete({
        role: args.role,
        system: args.system,
        prompt: args.prompt,
        files: args.files?.map((file) => ({ ...file, data: decode(file.data) })),
        cuts: args.cuts,
        timeoutMs: args.timeoutMs,
      });
    case 'transcribe':
      return models.transcribe(decode(args.data), args.mime);
    case 'embed':
      return models.embed(args.text);
  }
}

export function gateServers(config: GateConfig) {
  const { audit } = config;
  // Do not hand the core a route for registering URLs, even with the wrong
  // token. Each socket is mounted only in the container that needs it.
  const onDenied = (component: 'adapter' | 'core') => () => audit.blocked(component);
  async function guard(
    component: 'adapter' | 'core',
    run: () => unknown,
    request?: z.infer<typeof operation>,
  ) {
    try {
      return await run();
    } catch (error) {
      if (error instanceof Denied) {
        // Preflight rejections happen before an outbound attempt exists.
        if (!error.recorded) audit.blocked(component, request?.op, request?.trace, error.reason);
        // The core tells members when the budget is used up, so this refusal has its own status.
        throw new RpcError(error.reason === 'daily budget used up' ? 429 : 403);
      }
      if (error instanceof RpcError) {
        audit.blocked(component, request?.op, request?.trace, 'invalid operation');
        throw error;
      }
      throw new RpcError(502);
    }
  }
  const core = rpcServer(
    {
      '/v1/run': {
        token: config.coreToken,
        limit: 34 * 1024 * 1024,
        run: (body) => {
          const parsed = operation.safeParse(body);
          if (!parsed.success) {
            audit.blocked('core', 'rpc', undefined, 'invalid operation');
            throw new RpcError(400);
          }
          return guard('core', () => execute(config, parsed.data), parsed.data);
        },
      },
    },
    onDenied('core'),
  );
  function post(body: unknown, imported: boolean) {
    const parsed = postSchema.safeParse(body);
    if (!parsed.success || imported !== (parsed.data.origin === 'import')) throw new RpcError(400);
    config.sources.post(parsed.data);
  }
  const adapter = rpcServer(
    {
      '/v1/post': {
        token: config.adapterToken,
        run: (body) => guard('adapter', () => post(body, false)),
      },
      '/v1/import': {
        token: config.importToken,
        run: (body) => guard('adapter', () => post(body, true)),
      },
      '/v1/check-reply': {
        token: config.adapterToken,
        run: (body) =>
          guard('adapter', async () => {
            const check = z
              .strictObject({ trace: traceId, text: z.string().min(1).max(maxOutgoing) })
              .safeParse(body);
            if (!check.success) throw new RpcError(400);
            await checkReply(config, check.data.trace, check.data.text);
          }),
      },
    },
    onDenied('adapter'),
  );
  attachTunnel(core, audit);
  attachTunnel(adapter, audit, config.tunnels === false ? '' : config.adapterToken);
  return { core, adapter };
}

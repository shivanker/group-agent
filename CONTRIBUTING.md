# Contributing

Start with [the plan](PLAN.md) and [security boundaries](SECURITY.md). Keep changes small, add regression tests for observable behavior and use **synthetic fixtures only**. Never commit real identifiers, invite links, credentials, logs, media, chat exports, notes or databases. Check the staged diff and untracked paths before committing.

## Local checks

Use Linux with Node 24.14+ in the 24.x line. The source runs directly using Node's erasable TypeScript support. Use explicit `.ts` imports. Install FFmpeg and ffprobe with `fd` protocol support and libmp3lame. The test machines used FFmpeg 7.1.6.

```sh
npm ci --ignore-scripts
npm run check
npm run verify:compose
```

`npm run check` runs strict type checking, Prettier and Node tests. These use temporary SQLite files, local Unix sockets, synthetic media, mock transports and the installed Baileys library. No user account, API key or real chat is required. `npm run verify:compose` additionally builds the Linux images, restarts demo services and leaves the offline viewer available. Run `npm run demo:stop` to stop it. See [the benchmark](docs/benchmark.md) for a larger optional workload.

## Review by area

- **Baileys adapter** — keep Baileys dependencies in [packages/baileys](packages/baileys). Recheck original event envelopes, primary and alternate addressing, recovery, edits, revokes, secret persistence, media authentication and single-use submissions before upgrading Baileys. Exercise both connection paths through the gate.
- **[GOWA host adapter](packages/gowa/README.md)** — use synthetic signed webhooks and mock REST responses. Check signature rejection, one-group filtering, local queuing without delivery in intake mode and direct-tag replies in live mode. Verify the gate disables CONNECT for GOWA.
- **Core** — exercise duplicate events, restarts, stale claims, stale evidence, partial enrichment and import replay. Keep source changes and their queued work in one transaction. A scheduled task changes only with the job that finishes, and a run posts at most once. Provider prompts must use the evidence projection. Avoid serializing raw events, URLs, credentials or handles.
- **Gate** — add both an allowed case and a rejection case for each route. Verify a rejected attempt has one redacted audit record. Preserve exact grants across redirects, public-address checks and provider-specific request construction. Review [model capabilities](docs/models.md) with each preset change.
- **Viewer** — verify filters, in-flight updates, detail traces, an empty/unavailable log, foreign origins and narrow screens. Keep external resources, dynamic HTML and write operations out of the viewer.
- **Operator CLI** — keep [the entry point](scripts/agent.ts) runnable before dependency installation. Use only Node built-ins for runtime imports. Exercise new commands from a clean synthetic checkout, including a rejected invocation. [Host-side tests](test/ops) use temporary directories and fake Docker commands. CI also checks a real offline backup and restore.
- **Deployment** — update the image allowlist, Compose mounts, setup script and operator guide together when their contracts change. Keep the demo unable to call live services.

Run a focused test with `node --test test/core/worker.test.ts` or repeat the cross-provider exercise with `node --test test/integration/provider-loop.test.ts`. Report which checks were simulated and which used actual services. Live testing requires explicit consent and a dedicated test group.

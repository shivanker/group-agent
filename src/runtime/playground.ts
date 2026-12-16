import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { openReader } from '../core/memory/reader.ts';
import { temporaryIndex } from '../playground/demo.ts';
import { createPlayground } from '../playground/server.ts';
import { remoteGate } from '../shared/gateway.ts';
import { resolvePresets } from '../shared/presets.ts';
import { listenLocal } from '../shared/rpc.ts';
import { demo, endpoint, flag, group, onShutdown, run } from './common.ts';

run(async () => {
  const viewerPort = z.coerce.number().int().min(1024).max(65535).parse(process.env.VIEWER_PORT);
  if (demo) {
    const { gateway } = await import('./bridge.ts');
    const reader = temporaryIndex('/tmp/sample', group);
    const viewerOrigin = flag('DEMO_PLAYGROUND_SERVE')
      ? process.env.VIEWER_SERVE_ORIGIN
      : undefined;
    const server = createPlayground({ group, reader, viewerPort }, 4665, gateway, viewerOrigin);
    server.listen(4665, '0.0.0.0');
    onShutdown(() => {
      server.close();
      reader.close();
    });
    return;
  }
  setTimeout(() => process.kill(process.pid, 'SIGTERM'), 32 * 60_000).unref();
  const { key, rows } = z
    .strictObject({
      key: z.string().regex(/^[a-f0-9]{32}$/),
      rows: z
        .array(
          z.strictObject({
            senderId: z.string(),
            timestamp: z.number().int(),
            text: z.string(),
            forwarded: z.boolean(),
          }),
        )
        .optional(),
    })
    .parse(JSON.parse(readFileSync('/session/start.json', 'utf8')));
  const presets = resolvePresets(process.env);
  if (rows) presets.embedding = null; // Intake has no stored vectors.
  const reader = rows
    ? temporaryIndex('/tmp/intake', group, rows)
    : openReader('/context/memory.sqlite', group, presets.embedding ?? undefined);
  const gate = endpoint('gate-core');
  const server = createPlayground(
    {
      group,
      reader,
      viewerPort,
      live: { key, presets, intakeCount: rows?.length, models: (trace) => remoteGate(gate, trace) },
    },
    4666,
  );
  await listenLocal(server, '/session/http.sock');
  onShutdown(() => {
    server.close();
    reader.close();
  });
});

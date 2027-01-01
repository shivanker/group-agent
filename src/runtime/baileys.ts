import { startBaileys } from '../../packages/baileys/src/index.ts';
import { listenLocal } from '../shared/rpc.ts';
import { adapterServer, delivery, mediaLimit } from './adapter.ts';
import { demo, endpoint, flag, group, onShutdown, run } from './common.ts';

run(async () => {
  if (demo) throw new Error('Live adapter disabled in demo');
  const pairing = process.argv[2] === 'pair';
  const gate = endpoint('gate-adapter'),
    adapter = endpoint('adapter');
  const baileys = await startBaileys({
    groupId: group,
    dataDir: '/state',
    gateSocket: gate.socketPath,
    gateToken: gate.token,
    pairing,
    // The outcome of an API request is posted the same way as a planned message.
    schedules: flag('SCHEDULES') || !!process.env.TOOL_PERMIT_URL,
    maxMediaBytes: mediaLimit(process.env.MAX_MEDIA_MB),
    deliver: delivery(group, endpoint('core'), gate),
  });
  const server = adapterServer(baileys, adapter.token, gate);
  await listenLocal(server, adapter.socketPath);
  onShutdown(async () => {
    server.close();
    await baileys.close();
  });
});

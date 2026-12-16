import { startBaileys } from '../../packages/baileys/src/index.ts';
import { listenLocal } from '../shared/rpc.ts';
import { adapterServer, delivery } from './adapter.ts';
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
    schedules: flag('SCHEDULES'),
    deliver: delivery(group, endpoint('core'), gate),
  });
  const server = adapterServer(baileys, adapter.token, gate);
  await listenLocal(server, adapter.socketPath);
  onShutdown(async () => {
    server.close();
    await baileys.close();
  });
});

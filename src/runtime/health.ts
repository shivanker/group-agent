import { connect } from 'node:net';
import { callLocal } from '../shared/rpc.ts';
import { endpoint } from './common.ts';

const service = process.argv[2];
if (service === 'adapter') {
  const health = await callLocal(endpoint('adapter'), '/v1/health', null, { timeoutMs: 2000 });
  if (!(health && typeof health === 'object' && 'ready' in health && health.ready))
    process.exitCode = 1;
} else if (service === 'core' || service === 'gate-core') {
  const socket = connect(endpoint(service).socketPath);
  socket.once('connect', () => socket.end());
  socket.once('error', () => {
    process.exitCode = 1;
  });
} else process.exitCode = 1;

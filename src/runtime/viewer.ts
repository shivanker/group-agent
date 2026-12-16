import { readFileSync } from 'node:fs';
import { createViewer } from '../viewer/index.ts';

const port = Number(process.env.VIEWER_PORT);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid viewer port');
// Docker forwards the loopback-only published port from the gateway of this
// single-service bridge. Read Linux's route table without opening a socket.
// Both supported container architectures are little-endian.
const route = readFileSync('/proc/net/route', 'utf8')
  .split('\n')
  .map((line) => line.trim().split(/\s+/))
  .find((fields) => fields[1] === '00000000');
const hex = route?.[2];
if (!hex || !/^[A-Fa-f0-9]{8}$/.test(hex) || hex === '00000000')
  throw new Error('Missing private viewer bridge');
const gateway = Buffer.from(hex, 'hex').reverse().join('.');
const viewer = createViewer('/audit/requests.sqlite', {
  bridgePeer: gateway,
  serveOrigin: process.env.VIEWER_SERVE_ORIGIN,
  demo: process.env.MODE === 'demo',
});
viewer.listen(port, '0.0.0.0', () => console.info('Request viewer ready on loopback port', port));
process.on('SIGTERM', () => viewer.close());

import { gateway } from './bridge.ts';
import { createViewer } from '../viewer/index.ts';

const port = Number(process.env.VIEWER_PORT);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid viewer port');
const viewer = createViewer('/audit/requests.sqlite', {
  bridgePeer: gateway,
  serveOrigin: process.env.VIEWER_SERVE_ORIGIN,
  playground:
    process.env.MODE === 'demo'
      ? process.env.DEMO_PLAYGROUND_SERVE === 'true'
      : process.env.PLAYGROUND_ONLY === 'true',
  demo: process.env.MODE === 'demo',
});
viewer.listen(port, '0.0.0.0', () => console.info('Request viewer ready on loopback port', port));
process.on('SIGTERM', () => viewer.close());

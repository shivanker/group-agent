import type { Server } from 'node:http';
import { connect, type Socket } from 'node:net';
import { authorized } from '../shared/rpc.ts';
import { Audit, Denied, newTrace } from './audit.ts';
import { publicIp } from './network.ts';

const allowed = new Set(['web.whatsapp.com:443', 'mmg.whatsapp.net:443']);

async function dial(url: URL): Promise<Socket> {
  const host = await publicIp(url);
  return new Promise((resolve, reject) => {
    const remote = connect({ host, port: 443 });
    const timeout = setTimeout(() => remote.destroy(new Error('Timed out')), 6000);
    remote.once('error', reject);
    remote.once('close', () => clearTimeout(timeout));
    remote.once('connect', () => {
      clearTimeout(timeout);
      resolve(remote);
    });
  });
}

// End-to-end TLS stays with Baileys. Record only the authority, duration,
// byte counts and lifecycle. Only the adapter socket gets a CONNECT token.
export function attachTunnel(server: Server, audit: Audit, token?: string, open = dial) {
  server.on('connect', (req, client, head) => {
    const authority = req.url ?? '';
    const permitted =
      token && authorized(req.headers['proxy-authorization'], token) && allowed.has(authority);
    const url = permitted ? new URL('https://' + authority) : undefined;
    const row = audit.begin({
      component: token !== undefined ? 'adapter' : 'core',
      operation: 'tunnel',
      method: 'CONNECT',
      provider: 'whatsapp',
      trace: newTrace(),
      url,
    });
    client.on('error', () => client.destroy());
    if (!url) {
      row.progress.status = 403;
      row.failed(new Denied('disallowed destination'));
      client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    void open(url).then(
      (remote) => {
        if (client.destroyed) {
          remote.destroy();
          row.failed(new Error('Closed'));
          return;
        }
        let failed = false;
        const abort = () => {
          failed = true;
          remote.destroy();
          client.destroy();
        };
        remote.on('error', abort);
        client.on('error', abort);
        client.on('close', () => remote.destroy());
        remote.on('close', () => {
          row.progress.bytesIn = remote.bytesRead;
          row.progress.bytesOut = remote.bytesWritten;
          if (failed) row.failed(new Error('Connection lost'));
          else row.done();
          client.destroy();
        });
        row.progress.status = 200;
        row.connected();
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) remote.write(head);
        remote.pipe(client);
        client.pipe(remote);
      },
      (error: unknown) => {
        row.progress.status = 502;
        row.failed(error);
        client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      },
    );
  });
}

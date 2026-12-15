import { request, type ClientRequest } from 'node:http';
import { Agent, type RequestOptions } from 'node:https';
import { isAbsolute } from 'node:path';
import { connect } from 'node:tls';
import type { Duplex } from 'node:stream';

export const mediaHost = 'mmg.whatsapp.net';
export const socketHost = 'web.whatsapp.com';

// ws and Baileys' Node media downloader both call https.Agent. Never forward
// request options (including Host, lookup, CA or TLS overrides) into the tunnel.
export class GateAgent extends Agent {
  readonly #socket: string;
  readonly #token: string;
  readonly #host: typeof mediaHost | typeof socketHost | null;
  readonly #pending = new Set<ClientRequest>();
  #closed = false;

  constructor(socket: string, token: string, host: typeof mediaHost | typeof socketHost | null) {
    super({ keepAlive: false });
    if (!isAbsolute(socket) || !/^[\x21-\x7e]+$/.test(token)) {
      throw new Error('Invalid WhatsApp gate configuration');
    }
    this.#socket = socket;
    this.#token = token;
    this.#host = host;
  }

  override createConnection(
    options: RequestOptions,
    callback?: (err: Error | null, stream: Duplex) => void,
  ) {
    if (!callback) throw new Error('A connection callback is required');
    const host = this.#host;
    const fail = () => {
      // Node calls Agent callbacks with only an error on failure. The typings
      // require a stream even on this branch.
      callback(new Error('WhatsApp tunnel unavailable'), undefined!);
    };
    if (
      this.#closed ||
      !host ||
      (options.hostname ?? options.host) !== host ||
      Number(options.port) !== 443
    ) {
      queueMicrotask(fail);
      return undefined;
    }

    const authority = host + ':443';
    const req = request({
      socketPath: this.#socket,
      agent: false,
      method: 'CONNECT',
      path: authority,
      headers: { Host: authority, 'Proxy-Authorization': 'Bearer ' + this.#token },
    });
    this.#pending.add(req);
    const timeout = setTimeout(() => req.destroy(new Error('Gate timeout')), 10000);
    const finish = () => {
      clearTimeout(timeout);
      return this.#pending.delete(req);
    };
    const abort = () => {
      if (finish()) fail();
    };
    req.once('error', abort);
    req.once('close', abort);
    req.once('connect', (response, socket, head) => {
      if (response.statusCode !== 200 || head.length || this.#closed || !finish()) {
        socket.destroy();
        abort();
        return;
      }
      callback(null, connect({ socket, servername: host, rejectUnauthorized: true }));
    });
    req.end();
    return undefined;
  }

  override destroy() {
    this.#closed = true;
    for (const req of this.#pending) req.destroy();
    super.destroy();
  }
}

// Local-only, capability-specific HTTP over a filesystem Unix socket. No URL or
// proxy environment variable can turn this client into an Internet transport.
import { timingSafeEqual } from 'node:crypto';
import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { createServer, request, type IncomingMessage, type Server } from 'node:http';

export type Endpoint = { socketPath: string; token: string };

export class RpcError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`Local service returned ${status}`);
    this.status = status;
  }
}

export function authorized(header: string | undefined, token: string): boolean {
  if (!header || token.length < 32) return false;
  const actual = Buffer.from(header);
  const expected = Buffer.from(`Bearer ${token}`);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export async function readBytes(input: IncomingMessage, limit: number): Promise<Buffer> {
  if (Number(input.headers['content-length']) > limit) throw new RpcError(413);
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of input) {
    total += chunk.length;
    if (total > limit) throw new RpcError(413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

type Route = {
  token: string;
  limit?: number;
  run: (body: unknown) => Promise<unknown> | unknown;
};
export function rpcServer(routes: Record<string, Route>, denied?: () => void): Server {
  const server = createServer(
    { requestTimeout: 30_000, headersTimeout: 10_000 },
    async (req, res) => {
      try {
        const route = req.url && Object.hasOwn(routes, req.url) && routes[req.url];
        if (
          req.method !== 'POST' ||
          !route ||
          !authorized(req.headers.authorization, route.token)
        ) {
          denied?.();
          throw new RpcError(403);
        }
        if (req.headers['content-type'] !== 'application/json') throw new RpcError(415);
        const bytes = await readBytes(req, route.limit ?? 512 * 1024);
        let body: unknown;
        try {
          body = JSON.parse(bytes.toString('utf8'));
        } catch {
          throw new RpcError(400);
        }
        const result = await route.run(body);
        const binary = Buffer.isBuffer(result);
        res.writeHead(200, {
          'content-type': binary ? 'application/octet-stream' : 'application/json',
          'cache-control': 'no-store',
        });
        res.end(binary ? result : JSON.stringify(result ?? null));
      } catch (error) {
        // Never reflect payloads, stack traces, socket paths, provider errors or credentials.
        const status = error instanceof RpcError ? error.status : 500;
        res.writeHead(status, { connection: 'close' });
        res.end();
      }
    },
  );
  server.maxConnections = 32;
  return server;
}

export async function listenLocal(server: Server, socketPath: string): Promise<void> {
  const existing = lstatSync(socketPath, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isSocket()) throw new Error('Refusing to replace a non-socket');
    unlinkSync(socketPath);
  }
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.removeListener('error', reject);
      chmodSync(socketPath, 0o600);
      resolve();
    });
  });
}

export function callLocal(
  endpoint: Endpoint,
  path: string,
  value: unknown,
  options: { binary?: boolean; limit?: number; timeoutMs?: number } = {},
): Promise<unknown> {
  const body = Buffer.from(JSON.stringify(value));
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: endpoint.socketPath,
        path,
        method: 'POST',
        agent: false,
        signal: AbortSignal.timeout(options.timeoutMs ?? 150_000),
        headers: {
          authorization: `Bearer ${endpoint.token}`,
          'content-type': 'application/json',
          'content-length': body.length,
        },
      },
      async (res) => {
        try {
          if (res.statusCode !== 200) {
            res.destroy();
            throw new RpcError(res.statusCode ?? 502);
          }
          const bytes = await readBytes(res, options.limit ?? 2 * 1024 * 1024);
          resolve(options.binary ? bytes : JSON.parse(bytes.toString('utf8')));
        } catch (error) {
          res.destroy();
          reject(error instanceof RpcError ? error : new RpcError(502));
        }
      },
    );
    req.on('error', () => reject(new RpcError(503)));
    req.end(body);
  });
}

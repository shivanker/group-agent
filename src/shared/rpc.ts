// Local-only, capability-specific HTTP over a filesystem Unix socket. No URL or
// proxy environment variable can turn this client into an Internet transport.
import { timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, lstatSync, unlinkSync, writeFileSync, type Stats } from 'node:fs';
import { createServer, request, STATUS_CODES, type IncomingMessage, type Server } from 'node:http';
import { connect } from 'node:net';
import { DatabaseSync } from 'node:sqlite';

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
  // Preserve the connection long enough to send a 413 for a streaming request.
  for await (const chunk of input.iterator({ destroyOnReturn: false })) {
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
  function deny(status: number) {
    try {
      denied?.();
      return status;
    } catch {
      return 500;
    }
  }
  const server = createServer(
    { requestTimeout: 30_000, headersTimeout: 10_000 },
    async (req, res) => {
      let dispatched = false;
      try {
        const route = req.url && Object.hasOwn(routes, req.url) && routes[req.url];
        if (
          req.method !== 'POST' ||
          !route ||
          !authorized(req.headers.authorization, route.token)
        ) {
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
        // Handlers own their operation audits, including failures.
        dispatched = true;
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
        res.writeHead(dispatched ? status : deny(status), { connection: 'close' });
        res.end();
      }
    },
  );
  // CONNECT is handled separately by the gate tunnel.
  server.on('upgrade', (_req, socket) => {
    const status = deny(403);
    socket.on('error', () => socket.destroy());
    socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\n\r\n`, () =>
      socket.destroy(),
    );
  });
  server.maxConnections = 32;
  return server;
}

function lockSocket(socketPath: string): DatabaseSync {
  // Keep the same inode across restarts and mount points. Never open and close
  // an existing lock outside SQLite: that drops this process's POSIX locks.
  const file = socketPath + '.lock';
  try {
    writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stat = lstatSync(file);
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o777) !== 0o600 ||
    stat.size !== 0
  )
    throw new Error('Unsafe socket lock');

  const lock = new DatabaseSync(file);
  try {
    // No writes or journal. Closing (including process death) releases the lock.
    lock.exec('BEGIN EXCLUSIVE');
    return lock;
  } catch (error) {
    lock.close();
    throw error;
  }
}

async function removeStaleSocket(socketPath: string, existing: Stats) {
  if (!existing.isSocket()) throw new Error('Refusing to replace a non-socket');

  // A live listener from an older version may not have a lock.
  const probe = connect({ path: socketPath });
  try {
    await once(probe, 'connect');
    throw new Error('Socket already in use');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ECONNREFUSED') throw error;
  } finally {
    probe.destroy();
  }
  const current = lstatSync(socketPath);
  if (!current.isSocket() || current.dev !== existing.dev || current.ino !== existing.ino)
    throw new Error('Socket changed during startup');
  unlinkSync(socketPath);
}

export async function listenLocal(server: Server, socketPath: string): Promise<void> {
  // Linux sockaddr_un.sun_path has 108 bytes including the terminating NUL.
  if (!socketPath || socketPath.includes('\0') || Buffer.byteLength(socketPath) > 107)
    throw new Error('Invalid Unix socket path');
  const lock = lockSocket(socketPath);
  try {
    const existing = lstatSync(socketPath, { throwIfNoEntry: false });
    if (existing) await removeStaleSocket(socketPath, existing);
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const closed = () => reject(new Error('Socket closed during startup'));
    server.listen({ path: socketPath });
    server.once('error', reject);
    server.once('listening', resolve);
    server.once('close', closed);
    try {
      await promise;
      if (!server.listening) throw new Error('Socket closed during startup');
    } finally {
      server.off('error', reject);
      server.off('listening', resolve);
      server.off('close', closed);
    }
  } catch (error) {
    lock.close();
    throw error;
  }
  server.prependOnceListener('close', () => lock.close());
  try {
    chmodSync(socketPath, 0o600);
  } catch (error) {
    server.close();
    throw error;
  }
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

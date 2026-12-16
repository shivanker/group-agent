import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { z } from 'zod';
import { authorized, readBytes, RpcError } from '../shared/rpc.ts';
import { InvalidInput, playground, type Options } from './draft.ts';

const maxBytes = 20 * 1024 * 1024;
const fields = z.strictObject({
  question: z.string().trim().min(1).max(8000),
  model: z.enum(['smart', 'quick']),
  quote: z
    .string()
    .regex(/^[a-f0-9]{32}$/)
    .optional(),
  consent: z.literal('yes').optional(),
});
const search = z.strictObject({ query: z.string().trim().max(256) });

async function parse(req: IncomingMessage) {
  const type = req.headers['content-type'] ?? '';
  if (!/^multipart\/form-data;/i.test(type)) throw new RpcError(415);
  const bytes = await readBytes(req, maxBytes + 64 * 1024);
  const form = await new Response(new Uint8Array(bytes), { headers: { 'content-type': type } })
    .formData()
    .catch(() => {
      throw new RpcError(400);
    });
  const files: File[] = [];
  const values = new Map<string, string>();
  for (const [name, value] of form) {
    if (name === 'files' && typeof value !== 'string') files.push(value);
    else if (typeof value === 'string' && !values.has(name)) values.set(name, value);
    else throw new RpcError(400);
  }
  if (files.length > 4 || files.reduce((n, file) => n + file.size, 0) > maxBytes)
    throw new RpcError(413);
  const result = fields.safeParse(Object.fromEntries(values));
  if (!result.success) throw new InvalidInput('Enter a question and select a configured model.');
  return { ...result.data, files };
}

export function createPlayground(
  options: Options,
  port: number,
  bridgePeer?: string,
  demoViewerOrigin?: string,
) {
  // The real-context worker is Unix-socket only. Never accept a Serve host there.
  const serve = demoViewerOrigin ? new URL(demoViewerOrigin) : undefined;
  if (serve) {
    if (
      options.live ||
      serve.protocol !== 'https:' ||
      serve.origin !== demoViewerOrigin ||
      !/^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(serve.hostname) ||
      serve.port === '4665'
    )
      throw new Error('Expected a distinct demo viewer Serve origin');
    serve.port = '4665';
  }
  const app = playground(options);
  const assets = new Map<string, { type: string; body: Buffer }>();
  for (const [name, type] of Object.entries({
    'index.html': 'text/html',
    'app.css': 'text/css',
    'app.js': 'text/javascript',
  }))
    assets.set(name === 'index.html' ? '/' : '/' + name, {
      type,
      body: readFileSync(new URL('./static/' + name, import.meta.url)),
    });
  let busy = false;
  const server = createServer(
    { headersTimeout: 10000, requestTimeout: 60000 },
    async (req, res) => {
      res.setHeaders(
        new Headers({
          'Cache-Control': 'no-store',
          'Content-Security-Policy':
            "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; media-src blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'",
          'Cross-Origin-Opener-Policy': 'same-origin',
          'Cross-Origin-Resource-Policy': 'same-origin',
          'Referrer-Policy': 'no-referrer',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
        }),
      );
      function json(status: number, result: unknown) {
        if (status >= 400) res.setHeader('Connection', 'close');
        res
          .writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
          .end(JSON.stringify(result));
      }
      const deny = (status: number, error: string) => json(status, { error });
      const address = server.address();
      const expected = port || (typeof address === 'object' && address?.port);
      const { host, origin } = req.headers;
      const site = req.headers['sec-fetch-site'];
      const peer = req.socket.remoteAddress;
      const viaServe = serve && host === serve.host;
      const expectedOrigin = viaServe ? serve.origin : 'http://' + host;
      if (
        (peer && peer !== '127.0.0.1' && peer !== bridgePeer) ||
        (!viaServe && host !== '127.0.0.1:' + expected)
      )
        return deny(403, 'Open the playground at 127.0.0.1:' + expected + ' on this machine.');
      const asset = assets.get(req.url ?? '');
      if (
        (origin && origin !== expectedOrigin) ||
        (site &&
          site !== 'same-origin' &&
          site !== 'none' &&
          !(asset && req.headers['sec-fetch-mode'] === 'navigate'))
      )
        return deny(403, 'Cross-origin access denied.');
      if (req.method === 'GET' && asset) {
        res.writeHead(200, { 'Content-Type': asset.type + '; charset=utf-8' }).end(asset.body);
        return;
      }
      if (req.method === 'GET' && req.url === '/api/meta')
        return json(200, viaServe ? { ...app.meta, viewerOrigin: demoViewerOrigin } : app.meta);
      if (req.method !== 'POST' || !['/api/messages', '/api/draft'].includes(req.url ?? ''))
        return deny(404, 'Unknown request.');
      if (origin !== expectedOrigin) return deny(403, 'Open the local playground first.');
      if (
        options.live &&
        !authorized('Bearer ' + req.headers['x-playground-key'], options.live.key)
      )
        return deny(401, 'Check the private key in your terminal.');
      if (busy) return deny(429, 'A request is already running. Try again shortly.');
      busy = true;
      const stop = new AbortController();
      res.once('close', () => stop.abort());
      try {
        if (req.url === '/api/messages') {
          if (req.headers['content-type']?.split(';')[0] !== 'application/json')
            throw new RpcError(415);
          const bytes = await readBytes(req, 4096);
          let query;
          try {
            query = search.parse(JSON.parse(bytes.toString())).query;
          } catch {
            throw new RpcError(400);
          }
          return json(200, { messages: app.messages(query) });
        }
        const { question, model, quote, consent, files } = await parse(req);
        if (options.live && consent !== 'yes')
          return deny(403, 'Confirm provider processing for this draft.');
        json(200, await app.run(question, model, quote, files, stop.signal));
      } catch (error) {
        if (error instanceof InvalidInput) return deny(400, error.message);
        if (error instanceof RpcError && error.status === 413)
          return deny(413, 'Use up to four files, 20 MiB total.');
        if (error instanceof RpcError && [400, 415].includes(error.status))
          return deny(error.status, 'Invalid request.');
        deny(502, 'Preview unavailable. Check the model setup and local services.');
      } finally {
        busy = false;
      }
    },
  );
  server.maxConnections = 24;
  return server;
}

import http from 'node:http';
import { readFileSync } from 'node:fs';
import { BadRequest, parseFilters, parsePage, parseWatch, MAX_TEXT } from './query.ts';
import { AuditStore, Unavailable } from './store.ts';

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "require-trusted-types-for 'script'",
  "trusted-types 'none'",
].join('; ');

const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy': CSP,
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'Cache-Control': 'no-store',
};

const MAX_URL = 2048;

type Asset = { body: Buffer; type: string };

function asset(name: string, type: string): Asset {
  return { body: readFileSync(new URL(`./static/${name}`, import.meta.url)), type };
}

function loadAssets(): Map<string, Asset> {
  return new Map([
    ['/', asset('index.html', 'text/html; charset=utf-8')],
    ['/app.js', asset('app.js', 'text/javascript; charset=utf-8')],
    ['/live.js', asset('live.js', 'text/javascript; charset=utf-8')],
    ['/app.css', asset('app.css', 'text/css; charset=utf-8')],
    ['/favicon.svg', asset('favicon.svg', 'image/svg+xml')],
  ]);
}

/** True for IPv4 and IPv6 loopback addresses, including IPv4-mapped IPv6. */
export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const v4 = address.startsWith('::ffff:') ? address.slice(7) : address;
  return address === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4);
}

/**
 * Accepts only Host values naming loopback, so a DNS-rebinding page cannot read the API through
 * a hostname it controls. When `port` is known the Host port must match it too.
 */
export function isLoopbackHost(host: string | undefined, port: number | undefined): boolean {
  if (!host) return false;
  const match = /^(?:\[([0-9a-fA-F:]+)\]|([A-Za-z0-9.-]+))(?::(\d{1,5}))?$/.exec(host);
  if (!match) return false;
  const name = (match[1] ?? match[2] ?? '').toLowerCase();
  const loopback = name === 'localhost' || name === '::1' || isLoopbackAddress(name);
  if (!loopback) return false;
  if (port === undefined) return true;
  return Number(match[3] ?? 80) === port;
}

function send(
  res: http.ServerResponse,
  status: number,
  body: string | Buffer,
  type: string,
  extra: Record<string, string> = {},
) {
  const data = typeof body === 'string' ? Buffer.from(body) : body;
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': type,
    'Content-Length': String(data.length),
    ...extra,
  });
  res.end(res.req.method === 'HEAD' ? undefined : data);
}

function json(res: http.ServerResponse, status: number, value: unknown) {
  send(res, status, JSON.stringify(value), 'application/json; charset=utf-8');
}

function fail(res: http.ServerResponse, status: number, error: string, message: string) {
  json(res, status, { error, message });
}

/**
 * Creates the read-only audit viewer. The caller chooses the port and should listen on a loopback
 * address. In Compose only the loopback-published bridge gateway is additionally trusted.
 * A private Serve origin is an explicit single host and port, never a wildcard.
 */
export function createViewer(
  dbPath: string,
  {
    bridgePeer,
    serveOrigin,
    demo = false,
    playground = false,
  }: {
    bridgePeer?: string;
    serveOrigin?: string;
    demo?: boolean;
    playground?: boolean;
  } = {},
): http.Server {
  const serve = serveOrigin ? new URL(serveOrigin) : undefined;
  if (
    serve &&
    (serve.protocol !== 'https:' ||
      serve.origin !== serveOrigin ||
      !/^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(serve.hostname))
  ) {
    throw new Error('Expected one exact Tailscale Serve HTTPS origin');
  }
  const assets = loadAssets();
  const store = new AuditStore(dbPath);

  const server = http.createServer(
    { requestTimeout: 15_000, headersTimeout: 10_000 },
    (req, res) => {
      try {
        handle(req, res);
      } catch {
        if (!res.headersSent) fail(res, 500, 'internal', 'The viewer hit an unexpected error.');
        else res.destroy();
      }
    },
  );
  server.on('close', () => store.close());

  function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : undefined;
    if (
      !isLoopbackAddress(req.socket.remoteAddress) &&
      !(bridgePeer && req.socket.remoteAddress === bridgePeer)
    )
      return fail(res, 403, 'forbidden', 'The viewer only answers loopback clients.');
    const viaServe = serve && req.headers.host === serve.host;
    if (!viaServe && !isLoopbackHost(req.headers.host, port))
      return fail(res, 421, 'misdirected', 'The viewer does not recognize this host.');
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return send(
        res,
        405,
        '{"error":"method","message":"The viewer is read-only."}',
        'application/json',
        {
          Allow: 'GET, HEAD',
        },
      );
    }
    if ((req.url ?? '').length > MAX_URL)
      return fail(res, 414, 'uri_too_long', 'The request URL is too long.');

    const url = new URL(req.url ?? '/', 'http://localhost');
    const isApi = url.pathname.startsWith('/api/');
    const site = req.headers['sec-fetch-site'];
    const origin = req.headers.origin;
    // Data never leaves to other origins, including other localhost ports. Opening the page
    // itself from a link elsewhere is fine; it carries no data until its own scripts ask.
    const expectedOrigin = viaServe ? serve.origin : `http://${req.headers.host}`;
    const foreignOrigin = origin !== undefined && origin !== expectedOrigin;
    const foreignSite = site !== undefined && site !== 'same-origin' && site !== 'none';
    if (foreignOrigin || (foreignSite && (isApi || req.headers['sec-fetch-mode'] !== 'navigate')))
      return fail(res, 403, 'cross_origin', 'Cross-origin requests are not allowed.');

    if (!isApi) {
      const found = assets.get(url.pathname);
      if (!found) return fail(res, 404, 'not_found', 'Not found.');
      return send(res, 200, found.body, found.type, { 'Cache-Control': 'no-cache' });
    }

    try {
      api(url, res);
    } catch (error) {
      if (error instanceof BadRequest) return fail(res, 400, 'bad_request', error.message);
      if (error instanceof Unavailable) return fail(res, 503, 'unavailable', error.message);
      throw error;
    }
  }

  function api(url: URL, res: http.ServerResponse) {
    const path = url.pathname;
    const params = url.searchParams;
    if (path === '/api/records') {
      return json(res, 200, store.list(parseFilters(params), parsePage(params)));
    }
    if (path === '/api/updates') {
      const page = parsePage(params);
      if (page.before !== null) throw new BadRequest('updates take after, not before');
      return json(
        res,
        200,
        store.updates(parseFilters(params), page.after ?? 0, page.limit, parseWatch(params)),
      );
    }
    if (path === '/api/summary') return json(res, 200, store.summary(parseFilters(params)));
    if (path === '/api/meta')
      return json(res, 200, { ...store.meta(), demo, ...(playground && { playground: true }) });

    const record = /^\/api\/records\/(\d{1,15})$/.exec(path);
    if (record) {
      const found = store.get(Number(record[1]));
      if (!found) return fail(res, 404, 'not_found', 'No request with that ID.');
      return json(res, 200, { record: found, related: store.trace(found.trace) });
    }

    const trace = /^\/api\/traces\/([^/]+)$/.exec(path);
    if (trace) {
      let id: string;
      try {
        id = decodeURIComponent(trace[1]!);
      } catch {
        throw new BadRequest('Malformed trace ID.');
      }
      if (id.length > MAX_TEXT) throw new BadRequest('Trace ID is too long.');
      return json(res, 200, store.trace(id));
    }
    return fail(res, 404, 'not_found', 'Not found.');
  }

  return server;
}

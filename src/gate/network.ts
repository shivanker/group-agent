import { Resolver } from 'node:dns/promises';
import { request as http, type IncomingHttpHeaders } from 'node:http';
import { request as https } from 'node:https';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import { Denied, type Progress } from './audit.ts';

export function publicAddress(ip: string) {
  if (!isIP(ip) || ip.includes('%')) return false;
  const address = ipaddr.parse(ip);
  // Restrict IPv6 to allocated global unicast space as well as excluding
  // mapped, transition, documentation and special-use prefixes.
  return (
    address.range() === 'unicast' &&
    (address.kind() === 'ipv4' || address.match(ipaddr.IPv6.parse('2000::'), 3))
  );
}

export function webUrl(raw: string): URL {
  if (
    !/^https?:\/\/[^/]/i.test(raw) ||
    /[\\\s\p{C}]/u.test(raw) ||
    raw.length > 4096 ||
    !URL.canParse(raw)
  )
    throw new Denied('disallowed destination');
  const url = new URL(raw);
  if (
    url.port ||
    url.username ||
    url.password ||
    url.hostname.endsWith('.') ||
    /(?:^|\.)(?:localhost|internal|local|localdomain|onion|home|lan|invalid|test|arpa)$/i.test(
      url.hostname,
    )
  )
    throw new Denied('disallowed destination');
  const name = hostname(url);
  if (isIP(name) ? !publicAddress(name) : !name.includes('.'))
    throw new Denied('not a public address');
  return url;
}
function hostname(url: URL) {
  return url.hostname.replace(/^\[|\]$/g, '');
}

type Resolve = (host: string) => Promise<string[]>;
async function resolve(host: string) {
  const resolver = new Resolver({ timeout: 3000, tries: 1 });
  const lookup = async (family: 4 | 6) => {
    try {
      return await (family === 4 ? resolver.resolve4(host) : resolver.resolve6(host));
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === 'ENODATA' || code === 'ENOTFOUND') return [];
      throw error;
    }
  };
  return (await Promise.all([lookup(4), lookup(6)])).flat();
}

export async function publicIp(url: URL, lookup: Resolve = resolve) {
  const name = hostname(url);
  const addresses = isIP(name) ? [name] : await lookup(name);
  if (!addresses.length) throw new Error('No address');
  if (!addresses.every(publicAddress)) throw new Denied('not a public address');
  return addresses[0]!;
}

export type Outbound = {
  url: URL;
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  headers?: Record<string, string>;
  body?: Buffer;
  timeoutMs?: number;
  maxBytes?: number;
};
export type Response = { status: number; headers: IncomingHttpHeaders; body: Buffer };
export type Transport = (req: Outbound, progress: Progress) => Promise<Response>;

// The address vetted above is the address dialled. Host and TLS identity use
// the original hostname. Never follow redirects, read proxies or share agents.
export const send: Transport = async (req, stats) => {
  const ip = await publicIp(req.url);
  const secure = req.url.protocol === 'https:';
  const limit = req.maxBytes ?? 2 * 1024 * 1024;
  const signal = AbortSignal.timeout(req.timeoutMs ?? 90_000);
  return new Promise((resolve, reject) => {
    const request = (secure ? https : http)(
      {
        hostname: ip,
        port: secure ? 443 : 80,
        method: req.method,
        servername: isIP(hostname(req.url)) ? '' : hostname(req.url),
        path: req.url.pathname + req.url.search,
        headers: {
          ...req.headers,
          host: req.url.host,
          'accept-encoding': 'identity',
          ...(req.body ? { 'content-length': req.body.length } : {}),
        },
        agent: false,
        signal,
      },
      async (response) => {
        try {
          const status = (stats.status = response.statusCode ?? 502);
          if (
            response.headers['content-encoding'] &&
            response.headers['content-encoding'] !== 'identity'
          )
            throw new Denied('unsupported response');
          if (Number(response.headers['content-length']) > limit)
            throw new Denied('response too large');
          const chunks: Buffer[] = [];
          for await (const chunk of response) {
            stats.bytesIn += chunk.length;
            if (stats.bytesIn > limit) throw new Denied('response too large');
            chunks.push(chunk);
          }
          resolve({ status, headers: response.headers, body: Buffer.concat(chunks) });
        } catch (error) {
          response.destroy();
          reject(error);
        }
      },
    );
    request.on('error', reject);
    request.on('upgrade', (_response, socket) => {
      socket.destroy();
      reject(new Denied('unsupported response'));
    });
    request.on('finish', () => {
      stats.bytesOut = req.body?.length ?? 0;
    });
    request.end(req.body);
  });
};

import { convert } from 'html-to-text';
import { replyUrls } from '../shared/links.ts';
import { Audit, Denied } from './audit.ts';
import { publicIp, send, webUrl, type Transport } from './network.ts';
import type { Sources } from './sources.ts';

export type WebPolicy = {
  audit: Audit;
  sources: Sources;
  pages: boolean;
  search: boolean;
  fetchImportedLinks?: boolean;
  resolveReply?: (url: URL) => Promise<string>;
  transport?: Transport;
};

// Try to show a useful destination even when admission fails. No path,
// username, password, query, fragment or non-HTTP scheme reaches the log.
function displayUrl(raw: string) {
  if (!/^https?:\/\//i.test(raw) || !URL.canParse(raw)) return;
  return new URL(raw);
}

export async function readPage(policy: WebPolicy, trace: string, raw: string): Promise<string> {
  let next = raw;
  for (let hop = 0; ; hop++) {
    const source = policy.sources.find(next, policy.fetchImportedLinks);
    const result = await policy.audit.track(
      {
        trace,
        operation: 'page',
        method: 'GET',
        url: displayUrl(next),
        source,
      },
      async (progress) => {
        if (!policy.pages) throw new Denied('page reading disabled');
        if (hop > 4) throw new Denied('too many redirects');
        if (!source) throw new Denied('unapproved URL');
        const url = webUrl(next);
        const response = await (policy.transport ?? send)(
          {
            url,
            method: 'GET',
            headers: { accept: 'text/plain, text/html', 'user-agent': 'group-agent/0.1' },
            maxBytes: 1024 * 1024,
            timeoutMs: 12_000,
          },
          progress,
        );
        if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.location) {
          return { location: new URL(response.headers.location, url).href };
        }
        if (response.status !== 200) throw new Error('Page unavailable');
        const mime = response.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
        if (mime !== 'text/plain' && mime !== 'text/html') throw new Denied('unsupported response');
        const content = response.body.toString('utf8');
        const text =
          mime === 'text/plain'
            ? content
            : convert(content, {
                wordwrap: false,
                limits: { maxInputLength: 1024 * 1024, maxDepth: 32, maxChildNodes: 2048 },
                selectors: [
                  { selector: 'a', options: { ignoreHref: true } },
                  { selector: 'img', format: 'skip' },
                ],
              });
        return { text: text.trim().slice(0, 30_000) };
      },
    );
    if (result.location === undefined) return result.text!;
    next = result.location;
  }
}

export async function checkReply(
  policy: WebPolicy,
  trace: string,
  text: string,
  resolve = policy.resolveReply ?? publicIp,
) {
  const urls = replyUrls(text);
  if (!urls) {
    throw policy.audit.blocked('adapter', 'reply-link', trace, 'disallowed reply URL');
  }
  for (const raw of urls) {
    // An exact URL shared by a member can be cited back to the group
    // independently of the operator's historical page-reading policy.
    const source = policy.sources.find(raw, true);
    await policy.audit.track(
      {
        component: 'adapter',
        trace,
        operation: 'reply-link',
        method: 'CHECK',
        source,
        url: displayUrl(raw),
      },
      async () => {
        if (!source) throw new Denied('unapproved URL');
        await resolve(webUrl(raw));
      },
    );
  }
}

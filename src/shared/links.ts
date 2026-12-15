import { LinkifyIt } from 'linkify-it';
import tlds from 'tlds' with { type: 'json' };

const explicit = new LinkifyIt({ urlAuth: true });
const outgoing = new LinkifyIt({ urlAuth: true, fuzzyLink: true, fuzzyIP: true, tlds });
const http = /^https?:\/\//i;

export function postedUrls(text: string): string[] {
  return [
    ...new Set(
      explicit
        .match(text)
        ?.filter((m) => http.test(m.raw) && m.raw.length <= 4096)
        .map((m) => m.raw),
    ),
  ].slice(0, 16);
}

// Replies may quote only literal, fully qualified web URLs. Reject unsupported
// schemes, bare domains, protocol-relative URLs and ambiguous invisible text.
export function replyUrls(text: string): string[] | undefined {
  if (
    /[\\\p{Cf}]/u.test(text) ||
    /(?:^|[\s(<])(?:file|javascript|data|tel|mailto|whatsapp):/i.test(text)
  )
    return;
  const found = outgoing.match(text) ?? [];
  let end = 0;
  const urls: string[] = [];
  for (const match of found) {
    if (
      !http.test(match.raw) ||
      match.raw.length > 4096 ||
      /:\/\//.test(text.slice(end, match.index))
    )
      return;
    end = match.lastIndex;
    urls.push(match.raw);
  }
  if (/:\/\//.test(text.slice(end)) || urls.length > 16) return;
  return [...new Set(urls)];
}

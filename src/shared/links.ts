import { LinkifyIt } from 'linkify-it';
import tlds from 'tlds' with { type: 'json' };

const explicit = new LinkifyIt({ urlAuth: true });
const outgoing = new LinkifyIt({ urlAuth: true, fuzzyLink: true, fuzzyIP: true, tlds });
const http = /^https?:\/\//i;
// Invisible formatting, stray controls (not ordinary whitespace) and backslashes.
const hidden = '[\\p{Cf}\\\\\\0-\\x08\\x0e-\\x1f\\x7f-\\x9f]';
const hiddenAny = new RegExp(hidden, 'u');
const hiddenAll = new RegExp(hidden, 'gu');
const hiddenBefore = new RegExp(hidden + '$', 'u');
const hiddenAfter = new RegExp('^' + hidden, 'u');
const schemes = 'file|javascript|data|tel|mailto|whatsapp';
const unsupported = new RegExp(`(?:^|[\\s(<])(?:${schemes}):(?!\\s|$)`, 'i');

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

// Compatibility-normalize, then either drop invisible formatting (reading a
// backslash as a slash, as browsers do) or treat it as a word break.
function reading(text: string, mode: 'joined' | 'spaced') {
  return text
    .normalize('NFKC')
    .replace(/(?<=[a-z0-9-])。(?=[a-z0-9])/giu, '.')
    .replace(hiddenAll, (c) => (mode === 'spaced' ? ' ' : c === '\\' ? '/' : ''));
}

function scan(text: string) {
  // Bidi overrides can display any text in reverse; they are never needed in chat.
  if (unsupported.test(text) || /[\u202d\u202e]/.test(text)) return;
  const found = outgoing.match(text) ?? [];
  let end = 0;
  for (const match of found) {
    if (
      !http.test(match.raw) ||
      match.raw.length > 4096 ||
      /:\/\//.test(text.slice(end, match.index))
    )
      return;
    end = match.lastIndex;
  }
  if (/:\/\//.test(text.slice(end)) || found.length > 16) return;
  return found;
}

// Replies may quote only literal, fully qualified web URLs. Reject unsupported
// schemes, bare domains, protocol-relative URLs and links that invisible text
// or backslashes could disguise. Formatting elsewhere (bidi marks, ZWNJ, emoji
// joiners) is fine as long as every reading of the text finds the same links.
export function replyUrls(text: string): string[] | undefined {
  const found = scan(text);
  if (!found) return;
  for (const match of found) {
    if (
      hiddenBefore.test(text.slice(0, match.index)) ||
      hiddenAfter.test(text.slice(match.lastIndex)) ||
      hiddenAny.test(match.raw)
    )
      return;
  }
  const urls = found.map((m) => m.raw);
  for (const mode of ['joined', 'spaced'] as const) {
    const other = scan(reading(text, mode));
    if (other?.length !== urls.length || other.some((m, i) => m.raw !== urls[i])) return;
  }
  return [...new Set(urls)];
}

// Replace even ungranted and over-limit web links before provider calls. A
// link's path, query, credentials and fragment may all be private.
export function maskLinks(text: string, reference?: (url: string) => string): string {
  let result = '';
  let end = 0;
  for (const match of outgoing.match(text) ?? []) {
    result += text.slice(end, match.index);
    result +=
      reference && http.test(match.raw) && match.raw.length <= 4096
        ? reference(match.raw)
        : '[link]';
    end = match.lastIndex;
  }
  // Include unusual forms the link parser did not recognize.
  return (result + text.slice(end)).replace(/https?:\/\/\S+/giu, '[link]');
}

function redact(text: string) {
  const link = '[link]';
  let out = text
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\S+/gu, (part) => (/(?:[\\/]\p{Cf}*){2}[^\s\\/]/u.test(part) ? link : part))
    .replace(new RegExp(`(?<![\\p{L}\\p{N}])(?:${schemes}|https?|ftp):(?!\\s|$)\\S*`, 'giu'), link);
  for (const match of (outgoing.match(out) ?? []).reverse())
    out = out.slice(0, match.index) + link + out.slice(match.lastIndex);
  return out;
}

// A one-line citation excerpt with every link-like span (URLs, bare domains,
// emails, IPs) replaced by "[link]". Returns "" if the result would still not
// pass replyUrls as link-free text.
export function citationSnippet(text: string): string {
  for (const form of [text, reading(text, 'joined')]) {
    const snippet = redact(form);
    if (replyUrls(snippet)?.length === 0) return snippet;
  }
  return '';
}

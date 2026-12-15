import { LinkifyIt } from 'linkify-it';
import tlds from 'tlds' with { type: 'json' };

const links = new LinkifyIt({ urlAuth: true, fuzzyLink: true, fuzzyIP: true, tlds });
const http = /^https?:\/\//i;
// Invisible formatting, stray controls (not ordinary whitespace) and backslashes.
const hidden = '[\\p{Cf}\\\\\\0-\\x08\\x0e-\\x1f\\x7f-\\x9f]';
const hiddenAny = new RegExp(hidden, 'u');
const hiddenAll = new RegExp(hidden, 'gu');
const hiddenBefore = new RegExp(hidden + '$', 'u');
const hiddenAfter = new RegExp('^' + hidden, 'u');
const schemes = 'file|javascript|data|tel|mailto|whatsapp';
const unsupported = new RegExp(`(?:^|[\\s(<])(?:${schemes}):(?!\\s|$)`, 'i');

// A chat linkifier may stop at an en dash in a filename or a percent
// escape in a hostname. Only ordinary closing punctuation can follow the
// match in the same token. Otherwise redact through the end of the token
// and never treat the prefix (or another match inside it) as a grant.
function* spans(text: string) {
  const tail = /\S*/uy;
  let end = 0;
  for (const { index, lastIndex, raw } of links.match(text) ?? []) {
    if (index < end) continue;
    tail.lastIndex = lastIndex;
    const suffix = tail.exec(text)![0];
    const partial = /[^.,!?;:)\]}>"'’”»…。，！？、；：）】]/u.test(suffix);
    end = partial ? lastIndex + suffix.length : lastIndex;
    yield { index, lastIndex: end, raw, partial };
  }
}

export function postedUrls(text: string): string[] {
  const urls = new Set<string>();
  for (const { raw, partial } of spans(text)) {
    if (!partial && http.test(raw) && raw.length <= 4096) urls.add(raw);
    if (urls.size === 16) break;
  }
  return [...urls];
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
  const found = [...spans(text)];
  let end = 0;
  for (const match of found) {
    if (
      match.partial ||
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
  for (const match of spans(text)) {
    result += text.slice(end, match.index);
    result +=
      reference && !match.partial && http.test(match.raw) && match.raw.length <= 4096
        ? reference(match.raw)
        : '[link]';
    end = match.lastIndex;
  }
  // Include unusual forms the link parser did not recognize.
  return (result + text.slice(end)).replace(/https?:\/\/\S+/giu, '[link]');
}

function redact(text: string) {
  const link = '[link]';
  const out = text
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\S+/gu, (part) => (/(?:[\\/]\p{Cf}*){2}[^\s\\/]/u.test(part) ? link : part))
    .replace(new RegExp(`(?<![\\p{L}\\p{N}])(?:${schemes}|https?|ftp):(?!\\s|$)\\S*`, 'giu'), link);
  return maskLinks(out);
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

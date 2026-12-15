import type { Transcript } from '../../shared/models.ts';
import { limits } from './limits.ts';

/** `m:ss`, or `h:mm:ss` from one hour. */
export function formatTimestamp(seconds: number): string {
  const total = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

// Control characters other than tab and newline, and bidirectional overrides.
const unsafe = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩]/g;

/** Strips control characters, normalises line breaks and trims. */
export function clean(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(unsafe, '').trim();
}

const marker = '\n[truncated]';

/** Cuts text to at most `max` characters, marking the cut and never splitting a surrogate pair. */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = Math.max(0, max - marker.length);
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end) + marker;
}

/** One `[m:ss] text` line per segment, or the plain text when there are no usable segments. */
export function formatTranscript(transcript: Transcript, max: number): string {
  const lines = (transcript.segments ?? [])
    .slice(0, limits.maxSegments)
    .filter((s) => Number.isFinite(s.start) && typeof s.text === 'string' && clean(s.text))
    .map((s) => `[${formatTimestamp(s.start)}] ${clean(s.text).replace(/\s*\n\s*/g, ' ')}`);
  const text = lines.length > 0 ? lines.join('\n') : clean(transcript.text ?? '');
  return truncate(text, max);
}

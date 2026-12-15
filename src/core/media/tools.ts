// Runs ffmpeg and ffprobe on untrusted media.
//
// - No shell: arguments go straight to the executable, which comes from PATH in a minimal environment.
// - The input is opened by this process and handed over as file descriptor 3. The tools may only use
//   the `fd` protocol, so no demuxer can open another local file, a URL or a nested protocol.
// - Each call allowlists the demuxers it accepts, which rules out playlists (HLS, DASH), concat
//   lists and image sequences.
// - Each call has a wall-clock limit, a stdout byte cap and a fixed decoder thread count, and is
//   killed with SIGKILL when it exceeds any of them. Tool output is discarded, never surfaced.

import { spawn } from 'node:child_process';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MediaError } from './errors.ts';
import { limits } from './limits.ts';

export type RunOptions = { timeoutMs: number; maxOutputBytes: number; inputFd?: number };

/** Runs one command without a shell and returns its stdout. */
export function runTool(command: string, args: string[], options: RunOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const stdio: ('ignore' | 'pipe' | number)[] = ['ignore', 'pipe', 'pipe'];
    if (options.inputFd !== undefined) stdio.push(options.inputFd);
    const child = spawn(command, args, {
      stdio,
      shell: false,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LC_ALL: 'C' },
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let failure: MediaError | undefined;
    let settled = false;
    const settle = (error: MediaError | undefined, value?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value ?? Buffer.alloc(0));
    };
    const stop = (error: MediaError) => {
      failure ??= error;
      child.kill('SIGKILL');
    };
    const timer = setTimeout(
      () => stop(new MediaError('timeout', 'media processing timed out')),
      options.timeoutMs,
    );
    child.stdout?.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > options.maxOutputBytes) {
        stop(new MediaError('output_too_large', 'media processing produced too much output'));
      } else if (!failure) {
        chunks.push(chunk);
      }
    });
    child.stderr?.resume();
    child.on('error', (error: NodeJS.ErrnoException) => {
      settle(
        error.code === 'ENOENT'
          ? new MediaError('tool_missing', 'media tools are not installed')
          : new MediaError('tool_failed', 'media processing failed'),
      );
    });
    child.on('close', (code) => {
      if (failure) settle(failure);
      else if (code !== 0) settle(new MediaError('tool_failed', 'media processing failed'));
      else settle(undefined, Buffer.concat(chunks));
    });
  });
}

/** Writes the input to a private temporary directory for the duration of `use`, then removes it. */
export async function withInputFile<T>(
  data: Buffer,
  use: (path: string) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'group-agent-media-'));
  try {
    const path = join(dir, 'input');
    await writeFile(path, data, { mode: 0o600, flag: 'wx' });
    return await use(path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function runOnInput(
  command: string,
  path: string,
  args: string[],
  options: Omit<RunOptions, 'inputFd'>,
): Promise<Buffer> {
  const file = await open(path, 'r');
  try {
    return await runTool(command, args, { ...options, inputFd: file.fd });
  } finally {
    await file.close();
  }
}

function input(formats: readonly string[], seekSeconds?: number): string[] {
  return [
    ...['-protocol_whitelist', 'fd', '-format_whitelist', formats.join(',')],
    ...(seekSeconds ? ['-ss', seekSeconds.toFixed(3)] : []),
    ...['-fd', '3', '-i', 'fd:'],
  ];
}

const ffmpegHead = (): string[] => [
  ...['-hide_banner', '-loglevel', 'error', '-nostdin'],
  ...['-filter_threads', '1', '-threads', String(limits.threads)],
];

export type Probe = {
  format: string;
  /** Seconds, when the container reports it. */
  duration?: number;
  /** The first real video stream (cover art excluded). */
  video?: { width: number; height: number };
  hasAudio: boolean;
};

/** Identifies the container and streams. Fails with `malformed` if no allowed demuxer accepts it. */
export async function probe(path: string, formats: readonly string[]): Promise<Probe> {
  const args = [
    ...['-hide_banner', '-v', 'error'],
    ...input(formats),
    ...['-show_entries', 'format=format_name,duration:stream=codec_type,width,height'],
    ...['-show_entries', 'stream_disposition=attached_pic', '-of', 'json'],
  ];
  let raw: Buffer;
  try {
    raw = await runOnInput('ffprobe', path, args, {
      timeoutMs: limits.probeTimeoutMs,
      maxOutputBytes: limits.maxProbeBytes,
    });
  } catch (error) {
    if (error instanceof MediaError && error.code === 'tool_failed') {
      throw new MediaError('malformed', 'media could not be read');
    }
    throw error;
  }
  return parseProbe(raw);
}

type RawStream = {
  codec_type?: unknown;
  width?: unknown;
  height?: unknown;
  disposition?: { attached_pic?: unknown };
};

function parseProbe(raw: Buffer): Probe {
  let json: { format?: { format_name?: unknown; duration?: unknown }; streams?: unknown };
  try {
    json = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new MediaError('malformed', 'media could not be read');
  }
  const format = json.format?.format_name;
  if (typeof format !== 'string') throw new MediaError('malformed', 'media could not be read');
  const streams = (Array.isArray(json.streams) ? json.streams : []) as RawStream[];
  const duration = Number(json.format?.duration);
  const video = streams.find((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
  const width = Number(video?.width);
  const height = Number(video?.height);
  const result: Probe = {
    format,
    hasAudio: streams.some((s) => s.codec_type === 'audio'),
  };
  if (Number.isFinite(duration) && duration > 0) result.duration = duration;
  if (video) {
    if (!(width > 0 && height > 0)) throw new MediaError('malformed', 'media could not be read');
    if (width * height > limits.maxPixels) {
      throw new MediaError('too_large', 'media dimensions are too large');
    }
    result.video = { width, height };
  }
  return result;
}

const scale = (edge: number) =>
  `scale=${edge}:${edge}:force_original_aspect_ratio=decrease:force_divisible_by=2`;

/** One JPEG frame from the first video stream at `seconds`. */
export function extractFrame(
  path: string,
  formats: readonly string[],
  seconds: number,
): Promise<Buffer> {
  const args = [
    ...ffmpegHead(),
    ...input(formats, seconds),
    ...['-map', '0:V:0', '-an', '-sn', '-dn', '-frames:v', '1', '-vf', scale(limits.frameMaxEdge)],
    ...['-c:v', 'mjpeg', '-q:v', '5', '-f', 'image2pipe', 'pipe:1'],
  ];
  return runOnInput('ffmpeg', path, args, {
    timeoutMs: limits.frameTimeoutMs,
    maxOutputBytes: limits.maxFrameBytes,
  });
}

/** Re-encodes a still image (the first frame of an animation) as a smaller JPEG. */
export function shrinkImage(path: string, formats: readonly string[]): Promise<Buffer> {
  const args = [
    ...ffmpegHead(),
    ...input(formats),
    ...['-map', '0:v:0', '-frames:v', '1', '-vf', scale(limits.imageMaxEdge)],
    ...['-c:v', 'mjpeg', '-q:v', '3', '-f', 'image2pipe', 'pipe:1'],
  ];
  return runOnInput('ffmpeg', path, args, {
    timeoutMs: limits.imageTimeoutMs,
    maxOutputBytes: limits.maxImageBytes,
  });
}

/** The first audio stream as mono 16 kHz MP3, cut at `maxMediaSeconds`. */
export function extractAudio(path: string, formats: readonly string[]): Promise<Buffer> {
  const args = [
    ...ffmpegHead(),
    ...input(formats),
    ...['-map', '0:a:0', '-vn', '-sn', '-dn', '-t', String(limits.maxMediaSeconds)],
    ...['-ac', '1', '-ar', '16000', '-c:a', 'libmp3lame', '-b:a', '32k'],
    ...['-fs', String(limits.maxAudioBytes), '-f', 'mp3', 'pipe:1'],
  ];
  return runOnInput('ffmpeg', path, args, {
    timeoutMs: limits.audioTimeoutMs,
    maxOutputBytes: limits.maxAudioBytes,
  });
}

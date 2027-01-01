// Bounds for untrusted media. Every input, subprocess and description is capped by one of these.

import { maxFiles } from '../../shared/gateway.ts';
import { maxImportMedia } from '../backfill.ts';

const MiB = 1024 * 1024;

export const limits = {
  /** Largest accepted input, per kind. Checked before anything touches disk. */
  maxInputBytes: { image: 20 * MiB, pdf: 24 * MiB, audio: maxImportMedia, video: maxImportMedia },
  /** Images above this size are re-encoded smaller before they go to a model. */
  imageDirectMaxBytes: Math.floor(3.75 * MiB),
  /** Long edge of re-encoded images and of sampled video frames. */
  imageMaxEdge: 1568,
  frameMaxEdge: 768,
  /** Largest decoded frame the tools will open (about 8K UHD). */
  maxPixels: 40_000_000,
  /** Seconds of audio sent to transcription, and of video that frames are sampled from. */
  maxMediaSeconds: 60 * 60,
  /** Frames for the first look at a video, which is also the fewest that describe it. */
  firstFrames: 8,
  /** Frames when the model's choice cannot be read. */
  fallbackFrames: 32,
  maxFrames: maxFiles,
  /** Frames are never closer than this many seconds. A very short clip has fewer of them. */
  minFrameGap: 0.5,
  /** All frames of one call. The gate takes 34 MiB, and base64 adds a third. */
  maxFramesBytes: 20 * MiB,
  /** Output caps for each subprocess, enforced on its stdout. */
  maxFrameBytes: 1 * MiB,
  maxImageBytes: 4 * MiB,
  /** An hour at 32 kbit/s is 14.4 MB. */
  maxAudioBytes: 16 * MiB,
  maxProbeBytes: 64 * 1024,
  /** Wall-clock limits for each subprocess, in milliseconds. */
  probeTimeoutMs: 15_000,
  frameTimeoutMs: 20_000,
  imageTimeoutMs: 30_000,
  audioTimeoutMs: 360_000,
  /** Decoder threads per subprocess. */
  threads: 2,
  /** Cap on a description that a model writes. A transcript is returned whole. */
  maxTextChars: 12_000,
  /** What a prompt carries of a transcript, so that it stays below the gate's limit. */
  maxPromptTranscript: 200_000,
} as const;

/** Demuxers each kind may use. Playlists, concat lists and image sequences are never allowed. */
export const demuxers = {
  image: ['png_pipe', 'jpeg_pipe', 'webp_pipe', 'gif'],
  audio: ['ogg', 'mp3', 'wav', 'aac', 'flac', 'amr', 'mov', 'matroska'],
  video: ['mov', 'matroska', 'avi'],
} as const;

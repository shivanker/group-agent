// Bounds for untrusted media. Every input, subprocess and output is capped by one of these.

const MiB = 1024 * 1024;

export const limits = {
  /** Largest accepted input, per kind. Checked before anything touches disk. */
  maxInputBytes: { image: 20 * MiB, pdf: 24 * MiB, audio: 64 * MiB, video: 200 * MiB },
  /** Images above this size are re-encoded smaller before they go to a model. */
  imageDirectMaxBytes: Math.floor(3.75 * MiB),
  /** Long edge of re-encoded images and of sampled video frames. */
  imageMaxEdge: 1568,
  frameMaxEdge: 768,
  /** Largest decoded frame the tools will open (about 8K UHD). */
  maxPixels: 40_000_000,
  /** Seconds of audio sent to transcription, and of video that frames are sampled from. */
  maxMediaSeconds: 30 * 60,
  maxFrames: 8,
  /** Roughly one frame per this many seconds, until maxFrames. */
  secondsPerFrame: 2,
  /** Output caps for each subprocess, enforced on its stdout. */
  maxFrameBytes: 1 * MiB,
  maxImageBytes: 4 * MiB,
  maxAudioBytes: 16 * MiB,
  maxProbeBytes: 64 * 1024,
  /** Wall-clock limits for each subprocess, in milliseconds. */
  probeTimeoutMs: 15_000,
  frameTimeoutMs: 20_000,
  imageTimeoutMs: 30_000,
  audioTimeoutMs: 180_000,
  /** Decoder threads per subprocess. */
  threads: 2,
  /** Caps on the text this module returns. */
  maxTextChars: 12_000,
  maxDescriptionChars: 4_000,
  maxSegments: 2_000,
} as const;

/** Demuxers each kind may use. Playlists, concat lists and image sequences are never allowed. */
export const demuxers = {
  image: ['png_pipe', 'jpeg_pipe', 'webp_pipe', 'gif'],
  audio: ['ogg', 'mp3', 'wav', 'aac', 'flac', 'amr', 'mov', 'matroska'],
  video: ['mov', 'matroska', 'avi'],
} as const;

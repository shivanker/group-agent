export type MediaErrorCode =
  | 'too_large'
  | 'unsupported'
  | 'malformed'
  | 'timeout'
  | 'output_too_large'
  | 'tool_failed'
  | 'tool_missing'
  | 'missing';

/**
 * A failure while processing media. The message is fixed per code and safe to store or show:
 * it never includes paths, tool output or content from the media.
 */
export class MediaError extends Error {
  readonly code: MediaErrorCode;

  constructor(code: MediaErrorCode, message: string) {
    super(message);
    this.name = 'MediaError';
    this.code = code;
  }
}

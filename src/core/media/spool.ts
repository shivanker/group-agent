// Holds media from a chat export until the worker has turned it into text. Live media stays with
// the transport and never comes through here. A file is removed once its text is stored.
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { MediaError } from './errors.ts';

/** `<import message ID>-<attachment index>`. Also a valid attachment handle. */
export const importHandle = /^wa-import-[0-9a-f]{32}-(?:0|[1-9]\d?)$/;

export type Spool = ReturnType<typeof importSpool>;

export function importSpool(dir: string) {
  function path(handle: string) {
    if (!importHandle.test(handle)) throw new MediaError('missing', 'media is not available');
    return join(dir, handle);
  }
  return {
    has(handle: string) {
      return !!statSync(path(handle), { throwIfNoEntry: false })?.isFile();
    },
    put(handle: string, data: Buffer) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
      const file = path(handle);
      writeFileSync(file + '.part', data, { mode: 0o600 });
      renameSync(file + '.part', file);
    },
    read(handle: string) {
      try {
        return readFileSync(path(handle));
      } catch (error) {
        if (error instanceof MediaError) throw error;
        throw new MediaError('missing', 'media is not available');
      }
    },
    remove(handle: string) {
      rmSync(path(handle), { force: true });
    },
  };
}

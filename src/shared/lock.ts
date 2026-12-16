import { lstatSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export function lockFile(file: string, purpose: 'operator' | 'socket'): DatabaseSync {
  // Keep the same inode across restarts and mount points. Never open and close
  // an existing lock outside SQLite: that drops this process's POSIX locks.
  try {
    writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stat = lstatSync(file);
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o777) !== 0o600 ||
    stat.size !== 0
  )
    throw new Error('Unsafe ' + purpose + ' lock');

  const lock = new DatabaseSync(file);
  try {
    // No writes or journal. Closing (including process death) releases the lock.
    lock.exec('BEGIN EXCLUSIVE');
    return lock;
  } catch (error) {
    lock.close();
    throw error;
  }
}

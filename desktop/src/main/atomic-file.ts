import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

/**
 * Errors that mean "not now" rather than "never": on Windows, antivirus or
 * the search indexer holds a file for a moment after it changes.
 */
const TRANSIENT_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'EAGAIN']);
/** About a second of waiting in all before a lock counts as more than brief. */
const ATTEMPTS = 11;
const RETRY_DELAY_MS = 100;

function isTransient(error: unknown): boolean {
  return TRANSIENT_CODES.has((error as NodeJS.ErrnoException)?.code ?? '');
}

/** Blocks: every caller is synchronous, and this only runs on a failure. */
export function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withRetries<T>(attempt: () => T): T {
  for (let tries = 1; ; tries += 1) {
    try {
      return attempt();
    } catch (error) {
      if (tries >= ATTEMPTS || !isTransient(error)) throw error;
      pause(RETRY_DELAY_MS);
    }
  }
}

/**
 * Replaces `path` so that an interrupted save — power cut, killed process,
 * full disk — leaves the previous file whole. Written in place, the file
 * is truncated first and a cut in between leaves it broken.
 *
 * The new contents go to a file beside it, reach the disk, and only then
 * take its name: a rename is all or nothing. Throws, with `path` untouched,
 * if the save cannot finish.
 */
export function writeFileAtomic(path: string, data: string | Buffer): void {
  const temp = `${path}.tmp`;
  try {
    const fd = openSync(temp, 'w');
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    withRetries(() => renameSync(temp, path));
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch {
      // Whatever stopped the save may stop this too; the next save replaces it.
    }
    throw error;
  }
  syncDirectory(dirname(path));
}

/** So the rename itself survives a power cut. Not possible on Windows, where it is not needed. */
function syncDirectory(dir: string): void {
  try {
    const fd = openSync(dir, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Best effort: the data is already on disk, only the name may lag.
  }
}

/**
 * The file's bytes, or `null` when there is no file. Anything else that
 * stops the read — a lock that outlasts the retries, a disk error — is
 * thrown, so a caller can tell "nothing saved" from "can't read it now".
 */
export function readFileIfExists(path: string): Buffer | null {
  try {
    return withRetries(() => readFileSync(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw error;
  }
}

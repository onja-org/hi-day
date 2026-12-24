import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileIfExists, writeFileAtomic } from '../atomic-file';

/** The real functions, kept by the mock below so tests can fall through to them. */
const real = vi.hoisted(() => ({}) as { fs: typeof import('node:fs') });

vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>();
  real.fs = original;
  return {
    ...original,
    renameSync: vi.fn(original.renameSync),
    readFileSync: vi.fn(original.readFileSync),
  };
});

function locked(): Error {
  return Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
}

describe('writeFileAtomic', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(join(tmpdir(), 'atomic-file-'));
    file = join(dir, 'queue.json');
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    vi.mocked(fs.renameSync).mockImplementation(real.fs.renameSync);
    vi.mocked(fs.readFileSync).mockImplementation(real.fs.readFileSync);
  });

  it('replaces the file and leaves nothing beside it', () => {
    writeFileAtomic(file, 'first');
    writeFileAtomic(file, 'second');

    expect(fs.readFileSync(file, 'utf-8')).toBe('second');
    expect(fs.readdirSync(dir)).toEqual(['queue.json']);
  });

  it('leaves the previous file whole when a save is cut short', () => {
    writeFileAtomic(file, 'the hours already saved');
    vi.mocked(fs.renameSync).mockImplementation(() => {
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    });

    expect(() => writeFileAtomic(file, 'half a new')).toThrow(/ENOSPC/);
    expect(fs.readFileSync(file, 'utf-8')).toBe('the hours already saved');
    expect(fs.readdirSync(dir)).toEqual(['queue.json']);
  });

  it('waits out a brief lock rather than failing the save', () => {
    let refusals = 2;
    vi.mocked(fs.renameSync).mockImplementation((from, to) => {
      if (refusals-- > 0) throw locked();
      real.fs.renameSync(from, to);
    });

    writeFileAtomic(file, 'saved');

    expect(fs.readFileSync(file, 'utf-8')).toBe('saved');
  });

  it('gives up on a lock that does not clear, with the old file untouched', () => {
    writeFileAtomic(file, 'old');
    vi.mocked(fs.renameSync).mockImplementation(() => {
      throw locked();
    });

    expect(() => writeFileAtomic(file, 'new')).toThrow(/EBUSY/);
    expect(fs.readFileSync(file, 'utf-8')).toBe('old');
  });
});

describe('readFileIfExists', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(join(tmpdir(), 'atomic-file-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    vi.mocked(fs.readFileSync).mockImplementation(real.fs.readFileSync);
  });

  it('is null when there is no file', () => {
    expect(readFileIfExists(join(dir, 'missing.json'))).toBeNull();
  });

  it('waits out a brief lock', () => {
    const file = join(dir, 'held.json');
    fs.writeFileSync(file, 'contents');
    let refusals = 2;
    vi.mocked(fs.readFileSync).mockImplementation(((path: fs.PathOrFileDescriptor) => {
      if (refusals-- > 0) throw locked();
      return real.fs.readFileSync(path);
    }));

    expect(readFileIfExists(file)?.toString('utf-8')).toBe('contents');
  });

  it('throws, rather than reading as empty, when the file is there but unreadable', () => {
    const file = join(dir, 'held.json');
    fs.mkdirSync(file);

    expect(() => readFileIfExists(file)).toThrow();
  });
});

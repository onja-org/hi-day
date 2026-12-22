import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimeEntry } from '../api-client';
import { AuthStore } from '../auth-store';
import { OfflineCache } from '../offline-cache';
import { PendingTimerOps } from '../pending-timer-ops';

const safeStorage = vi.hoisted(() => ({
  isEncryptionAvailable: vi.fn(() => false),
  encryptString: vi.fn((value: string) => Buffer.from(value, 'utf-8')),
  decryptString: vi.fn((value: Buffer) => value.toString('utf-8')),
}));
vi.mock('electron', () => ({ safeStorage }));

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

const cutShort = () => {
  throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
};
const locked = () => Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });

const session = (deviceToken: string) => ({
  email: 'someone@example.com',
  organisationName: 'Acme',
  deviceId: 'device-1',
  deviceToken,
});

const entry: TimeEntry = {
  id: 'e1',
  projectId: 'p1',
  taskId: null,
  startedAt: '2026-10-09T08:00:00.000Z',
  endedAt: null,
  pausedAt: null,
  pausedSeconds: 0,
};

/** Login details, the offline cache and the queue all save the safe way. */
describe('saves that are cut short', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(join(tmpdir(), 'safe-saves-'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    vi.mocked(fs.renameSync).mockImplementation(real.fs.renameSync);
    vi.mocked(fs.readFileSync).mockImplementation(real.fs.readFileSync);
    vi.restoreAllMocks();
  });

  it('leave the previous login whole', () => {
    new AuthStore(dir).save(session('kept'));
    vi.mocked(fs.renameSync).mockImplementation(cutShort);

    expect(() => new AuthStore(dir).save(session('new'))).toThrow(/ENOSPC/);
    vi.mocked(fs.renameSync).mockImplementation(real.fs.renameSync);
    expect(new AuthStore(dir).load()?.deviceToken).toBe('kept');
    expect(fs.readdirSync(dir)).toEqual(['session.dat']);
  });

  it('do not sign somebody out over a brief lock', () => {
    new AuthStore(dir).save(session('kept'));
    let refusals = 2;
    vi.mocked(fs.readFileSync).mockImplementation(((path: fs.PathOrFileDescriptor) => {
      if (refusals-- > 0) throw locked();
      return real.fs.readFileSync(path);
    }));

    expect(new AuthStore(dir).load()?.deviceToken).toBe('kept');
  });

  it('leave the previous offline cache whole, running timer included', () => {
    new OfflineCache(dir).rememberRunning(entry);
    vi.mocked(fs.renameSync).mockImplementation(cutShort);

    new OfflineCache(dir).rememberRunning(null);
    vi.mocked(fs.renameSync).mockImplementation(real.fs.renameSync);

    expect(new OfflineCache(dir).read().runningEntry).toMatchObject({ id: 'e1' });
    expect(fs.readdirSync(dir)).toEqual(['offline-cache.json']);
  });

  it('never write over a garbled queue file that cannot be moved aside', () => {
    const file = join(dir, 'pending-timer-ops.json');
    const garbled = '[{"type":"start","at":"2026-10-09T07:0';
    fs.writeFileSync(file, garbled);
    vi.mocked(fs.renameSync).mockImplementation((from, to) => {
      if (String(from) === file) throw locked();
      real.fs.renameSync(from, to);
    });

    const ops = new PendingTimerOps(dir);
    ops.remember(entry);
    expect(ops.hasPending()).toBe(true);
    expect(real.fs.readFileSync(file, 'utf-8')).toBe(garbled);
  });
  it('keep somebody signed in while their login file stays locked', () => {
    const store = new AuthStore(dir);
    store.save(session('kept'));
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw locked();
    });

    expect(store.load()?.deviceToken).toBe('kept');
    vi.mocked(fs.readFileSync).mockImplementation(real.fs.readFileSync);
    expect(fs.existsSync(join(dir, 'session.dat'))).toBe(true);
  });

  it('wait a few seconds at launch for a locked login file before showing the login screen', () => {
    new AuthStore(dir).save(session('kept'));
    let refusals = 15;
    vi.mocked(fs.readFileSync).mockImplementation(((path: fs.PathOrFileDescriptor) => {
      if (refusals-- > 0) throw locked();
      return real.fs.readFileSync(path);
    }));

    expect(new AuthStore(dir).load()?.deviceToken).toBe('kept');
  });
  describe('a queue file held past the retries', () => {
    const queueFile = () => join(dir, 'pending-timer-ops.json');
    const holdQueueFile = () =>
      vi.mocked(fs.renameSync).mockImplementation((from, to) => {
        if (String(to) === queueFile()) throw locked();
        real.fs.renameSync(from, to);
      });
    const offline = { ok: false as const, message: 'Could not reach the server' };
    const client = {
      pauseTimer: vi.fn(() => Promise.resolve(offline)),
      stopTimer: vi.fn(() => Promise.resolve(offline)),
      startTimer: vi.fn(() => Promise.resolve(offline)),
      switchTimer: vi.fn(() => Promise.resolve(offline)),
    };

    it('keeps the stop, beside it and through a restart, and saves it once the file is free', async () => {
      let clock = 1_000_000;
      holdQueueFile();
      const ops = new PendingTimerOps(dir, undefined, { now: () => clock });
      ops.remember(entry);

      await ops.pause('t', client);

      expect(ops.load()).toMatchObject([{ type: 'stop', entryId: 'e1' }]);
      expect(fs.existsSync(queueFile())).toBe(false);
      expect(JSON.parse(real.fs.readFileSync(`${queueFile()}.replacement`, 'utf-8'))).toMatchObject([
        { type: 'stop', entryId: 'e1' },
      ]);

      const relaunched = new PendingTimerOps(dir, undefined, { now: () => clock });
      expect(relaunched.load()).toMatchObject([{ type: 'stop', entryId: 'e1' }]);

      vi.mocked(fs.renameSync).mockImplementation(real.fs.renameSync);
      clock += 5_000;
      expect(relaunched.load()).toMatchObject([{ type: 'stop', entryId: 'e1' }]);
      expect(JSON.parse(real.fs.readFileSync(queueFile(), 'utf-8'))).toMatchObject([
        { type: 'stop', entryId: 'e1' },
      ]);
      expect(fs.existsSync(`${queueFile()}.replacement`)).toBe(false);
    });

    it('never brings back an action removed while it was held', () => {
      const start = (opId: string, owner: string) => ({
        type: 'start',
        at: '2026-10-09T07:00:00.000Z',
        projectId: 'p1',
        taskId: null,
        opId,
        owner,
      });
      fs.writeFileSync(queueFile(), JSON.stringify([start('mine', 'u1'), start('theirs', 'u2')]));
      holdQueueFile();

      expect(new PendingTimerOps(dir).discardOtherOwners('u1')).toBe(1);

      vi.mocked(fs.renameSync).mockImplementation(real.fs.renameSync);
      const relaunched = new PendingTimerOps(dir);
      relaunched.setOwnerSource(() => 'u1');
      expect(relaunched.load()).toMatchObject([{ opId: 'mine' }]);
      expect(JSON.parse(real.fs.readFileSync(queueFile(), 'utf-8'))).toEqual([start('mine', 'u1')]);
    });
  });
});

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimeEntry } from '../api-client';
import { PendingTimerOps, type QueueSealer } from '../pending-timer-ops';

const entry: TimeEntry = {
  id: 'e1',
  projectId: 'p1',
  taskId: null,
  startedAt: '2026-10-09T08:00:00.000Z',
  endedAt: null,
  pausedAt: null,
  pausedSeconds: 0,
};
const offline = { ok: false as const, message: 'Could not reach the server' };

function client() {
  return {
    pauseTimer: vi.fn(() => Promise.resolve(offline)),
    stopTimer: vi.fn(() => Promise.resolve(offline)),
    startTimer: vi.fn(() => Promise.resolve(offline)),
    switchTimer: vi.fn(() => Promise.resolve(offline)),
  } as never;
}

/** Stands in for safeStorage: reversible, and refuses anything it didn't seal. */
function fakeSealer(available = true): QueueSealer {
  const PREFIX = 'SEALED:';
  return {
    available: () => available,
    seal: (text) => Buffer.from(PREFIX + Buffer.from(text).toString('base64')),
    open: (data) => {
      const raw = data.toString('utf-8');
      if (!raw.startsWith(PREFIX)) throw new Error('not sealed by us');
      return Buffer.from(raw.slice(PREFIX.length), 'base64').toString('utf-8');
    },
  };
}

const backdatedStart = [
  { type: 'start', at: '2026-10-01T06:00:00.000Z', projectId: 'p1', taskId: null, opId: 'forged' },
];

/**
 * The queue holds times the server accepts as when somebody worked. In
 * plain JSON anyone could add hours to it with a text editor.
 */
describe('PendingTimerOps with a sealer', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pending-ops-sealed-'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  const ops = (sealer = fakeSealer()) => new PendingTimerOps(dir, undefined, { sealer });

  it('keeps the queue sealed, with no plain copy', async () => {
    const queue = ops();
    queue.remember(entry);
    await queue.pause('t', client());

    expect(existsSync(join(dir, 'pending-timer-ops.json'))).toBe(false);
    const sealed = readFileSync(join(dir, 'pending-timer-ops.dat'), 'utf-8');
    expect(sealed).not.toContain('"stop"');
    expect(ops().load()).toMatchObject([{ type: 'stop', entryId: 'e1' }]);
  });

  it('brings across the plain queue an older version left, once', () => {
    writeFileSync(join(dir, 'pending-timer-ops.json'), JSON.stringify(backdatedStart));

    expect(ops().load()).toMatchObject([{ opId: 'forged' }]);
    expect(existsSync(join(dir, 'pending-timer-ops.json'))).toBe(false);
    expect(ops().load()).toMatchObject([{ opId: 'forged' }]);
  });

  it('never replays a plain file that appears after the queue was sealed', async () => {
    const queue = ops();
    queue.remember(entry);
    await queue.pause('t', client());
    writeFileSync(join(dir, 'pending-timer-ops.json'), JSON.stringify(backdatedStart));

    expect(ops().load()).toMatchObject([{ type: 'stop', entryId: 'e1' }]);
    expect(existsSync(join(dir, 'pending-timer-ops.json'))).toBe(false);
    expect(readdirSync(dir).some((name) => name.startsWith('pending-timer-ops.json.set-aside-'))).toBe(true);
  });

  it('still refuses a planted plain file once the queue has emptied', () => {
    expect(ops().load()).toEqual([]);
    writeFileSync(join(dir, 'pending-timer-ops.json'), JSON.stringify(backdatedStart));

    expect(ops().load()).toEqual([]);
  });

  it('sets aside, rather than replays, a sealed file that was edited', () => {
    expect(ops().load()).toEqual([]);
    writeFileSync(join(dir, 'pending-timer-ops.dat'), JSON.stringify(backdatedStart));

    expect(ops().load()).toEqual([]);
    expect(existsSync(join(dir, 'pending-timer-ops.dat'))).toBe(false);
    expect(readdirSync(dir).some((name) => name.startsWith('pending-timer-ops.dat.set-aside-'))).toBe(true);
  });

  /** Linux: a launch before the keyring is unlocked, then one after. */
  it('keeps hours queued during a launch that could not encrypt', async () => {
    expect(ops().load()).toEqual([]);
    const plainLaunch = ops(fakeSealer(false));
    plainLaunch.remember(entry);
    await plainLaunch.pause('t', client());

    expect(ops().load()).toMatchObject([{ type: 'stop', entryId: 'e1' }]);
    expect(existsSync(join(dir, 'pending-timer-ops.json'))).toBe(false);
  });

  it('stays plain on a machine that cannot encrypt, as the session does', async () => {
    const queue = ops(fakeSealer(false));
    queue.remember(entry);
    await queue.pause('t', client());

    expect(existsSync(join(dir, 'pending-timer-ops.dat'))).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, 'pending-timer-ops.json'), 'utf-8'))).toMatchObject([
      { type: 'stop' },
    ]);
  });
});

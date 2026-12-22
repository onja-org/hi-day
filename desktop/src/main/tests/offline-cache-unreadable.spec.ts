import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimeEntry } from '../api-client';
import { OfflineCache } from '../offline-cache';

const running: TimeEntry = {
  id: 'e1',
  projectId: 'p1',
  taskId: null,
  startedAt: '2026-10-09T08:00:00.000Z',
  endedAt: null,
  pausedAt: null,
  pausedSeconds: 0,
};

/**
 * The cache holds the timer that was running offline. A file that is there
 * but can't be read used to start an empty cache, and the next save wrote
 * over it.
 */
describe('OfflineCache when its file cannot be read', () => {
  let dir: string;
  let file: string;
  let clock: number;
  const cache = () => new OfflineCache(dir, () => new Date(clock));

  /** A directory where the file should be: every read fails, as a held file's does. */
  const makeUnreadable = () => mkdirSync(file);
  const makeReadable = (state: object) => {
    rmSync(file, { recursive: true, force: true });
    writeFileSync(file, JSON.stringify(state));
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'offline-cache-unreadable-'));
    file = join(dir, 'offline-cache.json');
    clock = Date.parse('2026-10-09T09:00:00.000Z');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('never writes over it, and keeps what changes meanwhile', () => {
    makeUnreadable();
    const offline = cache();

    offline.rememberContact();

    expect(statSync(file).isDirectory()).toBe(true);
    expect(offline.read().lastContactAt).toBe('2026-10-09T09:00:00.000Z');
  });

  it('keeps the running timer from the file, with changes made meanwhile on top, once it reads', () => {
    makeUnreadable();
    const offline = cache();
    offline.rememberContact();

    makeReadable({ deviceId: 'd1', runningEntry: running, tasks: { p1: [] } });
    clock += 5_000;

    const state = offline.read();
    expect(state.runningEntry).toMatchObject({ id: 'e1' });
    expect(state.deviceId).toBe('d1');
    expect(state.lastContactAt).toBe('2026-10-09T09:00:00.000Z');
    expect(JSON.parse(readFileSync(file, 'utf-8'))).toMatchObject({
      runningEntry: { id: 'e1' },
      lastContactAt: '2026-10-09T09:00:00.000Z',
    });
  });

  it('does not try the file again on every call while it is unreadable', () => {
    makeUnreadable();
    const offline = cache();
    offline.read();

    makeReadable({ runningEntry: running });

    expect(offline.read().runningEntry).toBeNull();
    clock += 5_000;
    expect(offline.read().runningEntry).toMatchObject({ id: 'e1' });
  });

  it('still replaces it on sign-out', () => {
    makeUnreadable();
    const offline = cache();
    offline.read();
    rmSync(file, { recursive: true });

    offline.clear();

    expect(JSON.parse(readFileSync(file, 'utf-8'))).toMatchObject({ runningEntry: null });
  });

  it('keeps a garbled file on disk rather than writing over it', () => {
    writeFileSync(file, '{"runningEntry":{"id":"e1"');
    const offline = cache();

    offline.rememberContact();

    const aside = readdirSync(dir).find((name) => name.startsWith('offline-cache.json.set-aside-'));
    expect(aside).toBeDefined();
    expect(readFileSync(join(dir, aside!), 'utf-8')).toContain('"id":"e1"');
  });
  it('adds hours finished meanwhile to the total in the file, rather than replacing it', () => {
    const day = '2026-10-09';
    makeUnreadable();
    const offline = cache();
    offline.addWorkedSeconds('p1', 600);

    makeReadable({
      today: { day, workedSeconds: 3600, deviceSeconds: 3600, projects: [{ projectId: 'p1', seconds: 3600 }] },
    });
    clock += 5_000;

    expect(offline.todayTotals()).toMatchObject({
      workedSeconds: 4200,
      projects: [{ projectId: 'p1', seconds: 4200 }],
    });
  });
});

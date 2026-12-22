import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LastStopStore, recoveredStopReason, type LastStop } from '../last-stop';

// The reminder that follows a stop Hi Day made used to say only "You're
// not tracking time": what stopped it was a yes/no flag held in memory,
// which could not say which stop it was, and a relaunch wiped it.
describe('LastStopStore: the last stop Hi Day made itself', () => {
  const dirs: string[] = [];
  const dir = (): string => {
    const made = mkdtempSync(join(tmpdir(), 'last-stop-'));
    dirs.push(made);
    return made;
  };
  afterEach(() => {
    dirs.splice(0).forEach((made) => rmSync(made, { recursive: true, force: true }));
  });

  const IDLE_STOP: LastStop = {
    reason: 'idle',
    at: '2026-12-10T06:03:00.000Z',
    idleMinutes: 1,
    projectId: 'p1',
    taskId: null,
  };

  it('is still known after a relaunch', () => {
    const userData = dir();
    new LastStopStore(userData).save(IDLE_STOP);

    expect(new LastStopStore(userData).load()).toEqual(IDLE_STOP);
  });

  it('is forgotten once the person starts or stops the timer themselves', () => {
    const userData = dir();
    const store = new LastStopStore(userData);
    store.save(IDLE_STOP);

    store.clear();

    expect(new LastStopStore(userData).load()).toBeNull();
  });

  it('reads a damaged file as no stop, rather than failing', () => {
    const userData = dir();
    writeFileSync(join(userData, 'last-stop.json'), '{not json');

    expect(new LastStopStore(userData).load()).toBeNull();
  });
});

// An update restart ended after the hour used to reach the timesheet as
// "Hi Day closed unexpectedly" while the notice said it was an update.
describe('recoveredStopReason: why crash recovery ended the timer', () => {
  it('names an update restart', () => {
    expect(recoveredStopReason('update')).toBe('app_update');
  });

  it('names a shutdown whose stop never reached the server', () => {
    expect(recoveredStopReason('shutdown')).toBe('shutdown');
  });

  it('calls anything with nothing written down a crash', () => {
    expect(recoveredStopReason(null)).toBe('app_closed_unexpectedly');
    expect(recoveredStopReason(undefined)).toBe('app_closed_unexpectedly');
  });
});

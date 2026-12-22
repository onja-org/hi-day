import { describe, expect, it } from 'vitest';
import {
  intervalFromEnv,
  isPackagedBuild,
  offlineSimulated,
  startupWindowDelayMs,
} from '../tuning';

describe('isPackagedBuild', () => {
  const electron = { ...process.versions, electron: '43.0.0' };

  it('is true for an installed Electron app', () => {
    expect(isPackagedBuild({ versions: electron })).toBe(true);
  });

  it('is false under `electron .`, where Electron sets defaultApp', () => {
    expect(isPackagedBuild({ versions: electron, defaultApp: true })).toBe(false);
  });

  it('is false in plain Node, as in these tests', () => {
    expect(isPackagedBuild()).toBe(false);
  });
});

/**
 * Developer overrides only. In an installed build each one would be a
 * switch the person being tracked could flip: stop every upload, or move
 * how long a crashed timer counts.
 */
describe('developer overrides in an installed build', () => {
  it('ignores WM_SIMULATE_OFFLINE', () => {
    expect(offlineSimulated({ WM_SIMULATE_OFFLINE: '1' }, false)).toBe(true);
    expect(offlineSimulated({ WM_SIMULATE_OFFLINE: '1' }, true)).toBe(false);
  });

  it('ignores interval overrides', () => {
    const env = { WM_CRASH_RECOVERY_WINDOW_MS: '999999999' };
    expect(intervalFromEnv('WM_CRASH_RECOVERY_WINDOW_MS', 5_000, env, false)).toBe(999999999);
    expect(intervalFromEnv('WM_CRASH_RECOVERY_WINDOW_MS', 5_000, env, true)).toBe(5_000);
  });

  it('ignores the startup window delay', () => {
    const env = { WM_STARTUP_WINDOW_DELAY_MS: '2000' };
    expect(startupWindowDelayMs(env, false)).toBe(2_000);
    expect(startupWindowDelayMs(env, true)).toBe(0);
  });
});

describe('intervalFromEnv in a dev build', () => {
  it('keeps the default for a missing, non-numeric or tiny value', () => {
    expect(intervalFromEnv('X', 5_000, {}, false)).toBe(5_000);
    expect(intervalFromEnv('X', 5_000, { X: 'soon' }, false)).toBe(5_000);
    expect(intervalFromEnv('X', 5_000, { X: '10' }, false)).toBe(5_000);
  });
});

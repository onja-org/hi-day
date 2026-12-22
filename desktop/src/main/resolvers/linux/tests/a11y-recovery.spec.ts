import { describe, expect, it, vi } from 'vitest';
import type { AccessibilityFacts } from '../a11y-diagnosis';
import { LAUNCHER_PATHS, findLauncher, shouldStartLauncher, startLauncher } from '../a11y-recovery';
import { EventRegistrationError } from '../atspi';
import { keepConnecting } from '../index';

const serviceUnknown = Object.assign(new Error('The name org.a11y.Bus was not provided'), {
  type: 'org.freedesktop.DBus.Error.ServiceUnknown',
});

const facts = (overrides: Partial<AccessibilityFacts> = {}): AccessibilityFacts => ({
  install: 'deb',
  packageStatus: 'install ok installed',
  packageVersion: '2.44.0-3',
  serviceFile: false,
  launcherRunning: false,
  ...overrides,
});

describe('finding the accessibility bus launcher', () => {
  it('takes the first install location that exists', () => {
    expect(findLauncher((path) => path === '/usr/lib/at-spi2-core/at-spi-bus-launcher')).toBe(
      '/usr/lib/at-spi2-core/at-spi-bus-launcher',
    );
    expect(findLauncher((path) => LAUNCHER_PATHS.includes(path))).toBe(LAUNCHER_PATHS[0]);
  });

  it('returns null when at-spi2-core is not on disk', () => {
    expect(findLauncher(() => false)).toBeNull();
  });
});

describe('when Hi Day starts the accessibility bus itself', () => {
  const launcher = '/usr/libexec/at-spi-bus-launcher';

  it('does, when the session has no such service but the launcher is installed', () => {
    expect(shouldStartLauncher(serviceUnknown, facts(), launcher)).toBe(true);
  });

  it('does not when the launcher is already running', () => {
    expect(shouldStartLauncher(serviceUnknown, facts({ launcherRunning: true }), launcher)).toBe(false);
  });

  it('does not when there is no launcher to start', () => {
    expect(shouldStartLauncher(serviceUnknown, facts(), null)).toBe(false);
  });

  it('does not for failures a launcher would not fix', () => {
    expect(shouldStartLauncher(new Error('Connection timed out'), facts(), launcher)).toBe(false);
  });

  it('starts it detached, so it outlives Hi Day like the desktop-started one', () => {
    const child = { unref: vi.fn(), on: vi.fn() };
    const spawnProcess = vi.fn(() => child);
    startLauncher(launcher, () => undefined, spawnProcess);
    expect(spawnProcess).toHaveBeenCalledWith(launcher, ['--launch-immediately'], {
      detached: true,
      stdio: 'ignore',
    });
    expect(child.unref).toHaveBeenCalled();
  });

  it('logs rather than throws when it cannot be started', () => {
    const log = vi.fn();
    startLauncher(launcher, log, () => {
      throw new Error('EACCES');
    });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('could not start'));
  });
});

/**
 * Giving up after the start-up attempts left website tracking off until Hi
 * Day was restarted, however soon the cause went away.
 */
describe('reaching the bus later', () => {
  const noWait = (): Promise<void> => Promise.resolve();

  it('keeps trying until the bus answers, reporting each failure', async () => {
    const start = vi
      .fn()
      .mockRejectedValueOnce(serviceUnknown)
      .mockRejectedValueOnce(serviceUnknown)
      .mockResolvedValueOnce(undefined);
    const onFailure = vi.fn();
    await expect(keepConnecting({ start }, onFailure, 0, 0, noWait)).resolves.toBe(true);
    expect(start).toHaveBeenCalledTimes(3);
    expect(onFailure).toHaveBeenCalledTimes(2);
  });

  it('waits between attempts, sooner the first time after starting the launcher', async () => {
    const start = vi.fn().mockRejectedValueOnce(serviceUnknown).mockResolvedValueOnce(undefined);
    const waits: number[] = [];
    await keepConnecting({ start }, () => undefined, 2_000, 30_000, (ms) => {
      waits.push(ms);
      return Promise.resolve();
    });
    expect(waits).toEqual([2_000, 30_000]);
  });

  it('stops when the registry refuses the subscription, which retrying cannot change', async () => {
    const start = vi.fn().mockRejectedValue(new EventRegistrationError('refused'));
    await expect(keepConnecting({ start }, () => undefined, 0, 0, noWait)).resolves.toBe(false);
    expect(start).toHaveBeenCalledTimes(1);
  });
});

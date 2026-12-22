import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { serviceMissing, type AccessibilityFacts } from './a11y-diagnosis';

/**
 * Where at-spi2-core installs the program that runs the accessibility bus.
 * Debian and Ubuntu use `/usr/libexec` from 20.04 on; older and other
 * distributions keep it under the package's own lib directory.
 */
export const LAUNCHER_PATHS = [
  '/usr/libexec/at-spi-bus-launcher',
  '/usr/lib/at-spi2-core/at-spi-bus-launcher',
  '/usr/libexec/at-spi2-core/at-spi-bus-launcher',
  '/usr/lib/at-spi2/at-spi-bus-launcher',
];

export function findLauncher(exists: (path: string) => boolean = existsSync): string | null {
  return LAUNCHER_PATHS.find((path) => exists(path)) ?? null;
}

/**
 * Start the accessibility bus ourselves when the session can't.
 *
 * The desktop normally starts `at-spi-bus-launcher` on demand, through
 * D-Bus activation of `org.a11y.Bus`. When that name is unknown but the
 * program is on disk — the session's service file missing or not seen,
 * the user unit not loaded — nothing else will ever start it, and website
 * tracking stays off for good. The launcher takes the `org.a11y.Bus` name
 * itself, so browsers started from then on find the bus as usual.
 *
 * Only for an unknown name, and only once the launcher is known not to be
 * running: a second launcher would find the name taken and exit, but
 * there is no reason to make it try.
 */
export function shouldStartLauncher(
  error: unknown,
  facts: AccessibilityFacts,
  launcherPath: string | null,
): launcherPath is string {
  return launcherPath !== null && !facts.launcherRunning && serviceMissing(error);
}

type Spawn = (
  command: string,
  args: string[],
  options: { detached: boolean; stdio: 'ignore' },
) => { unref: () => void; on: (event: 'error', listener: (error: Error) => void) => unknown };

/**
 * Detached, so the bus belongs to the session rather than to Hi Day: other
 * apps' accessibility (screen readers included) keeps working after Hi Day
 * quits, exactly as when the desktop starts it.
 */
export function startLauncher(
  launcherPath: string,
  log: (line: string) => void,
  spawnProcess: Spawn = spawn,
): void {
  try {
    const child = spawnProcess(launcherPath, ['--launch-immediately'], {
      detached: true,
      stdio: 'ignore',
    });
    child.on('error', (error) => log(`[linux-resolver] could not start ${launcherPath}: ${error.message}`));
    child.unref();
    log(`[linux-resolver] started ${launcherPath}`);
  } catch (error) {
    log(`[linux-resolver] could not start ${launcherPath}: ${String(error)}`);
  }
}

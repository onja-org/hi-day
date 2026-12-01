import { existsSync, readdirSync, readFileSync } from 'node:fs';

/**
 * Why website tracking is off on Linux, worked out on the machine itself.
 *
 * The side-car's message lands on the web Devices page (`urlCaptureDetail`),
 * and for most people that page is the only place anyone sees it: the person
 * being tracked is rarely someone who can open a terminal. One fixed message
 * ("install at-spi2-core") was given for causes that need different fixes —
 * an AppImage on a machine without the package, a `.deb` update whose
 * dependency step never finished, a package installed but not picked up, an
 * Ubuntu 20.04 bus this build cannot open — so finding out which meant
 * somebody running commands at that person's desk. These are the same
 * checks, read from files any user can read, so the Devices page can say
 * which one it is.
 *
 * Only runs when the bus could not be reached, so its cost (one read of
 * dpkg's status file, one pass over `/proc`) is paid once per failed start.
 *
 * Never tells anyone to run `gsettings set org.gnome.desktop.interface
 * toolkit-accessibility true`: it is not what makes a browser expose its
 * address bar (browser-activation.ts is), and the person being tracked can
 * turn it back off, so nothing may depend on it.
 */

/** The server rejects a heartbeat whose detail is longer (heartbeat.dto.ts). */
export const MAX_DETAIL_LENGTH = 500;

const PACKAGE = 'at-spi2-core';
const HI_DAY_PACKAGE = 'hiday';
const DPKG_STATUS = '/var/lib/dpkg/status';
const SERVICE_FILE = 'dbus-1/services/org.a11y.Bus.service';
/** `/proc/<pid>/comm` holds at most 15 characters of the name. */
const LAUNCHER_COMM = 'at-spi-bus-laun';
const INSTALLED = 'install ok installed';

export type InstallKind = 'appimage' | 'deb' | 'unknown';

export interface AccessibilityFacts {
  install: InstallKind;
  /**
   * dpkg's `Status:` for at-spi2-core ("install ok installed", "install ok
   * unpacked", …), null when dpkg has no record of it, and undefined on a
   * machine without dpkg, where the package can't be looked up at all.
   */
  packageStatus: string | null | undefined;
  packageVersion: string | null;
  /** `org.a11y.Bus.service` in any D-Bus services directory. */
  serviceFile: boolean;
  /** An `at-spi-bus-launcher` process is running (any user's). */
  launcherRunning: boolean;
}

export interface FactSources {
  env: NodeJS.ProcessEnv;
  /** Null when the file can't be read. */
  readFile: (path: string) => string | null;
  exists: (path: string) => boolean;
  /** The short names (`comm`) of running processes. */
  processNames: () => string[];
}

const systemSources: FactSources = {
  env: process.env,
  readFile: (path) => {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return null;
    }
  },
  exists: (path) => existsSync(path),
  processNames: () => {
    try {
      return readdirSync('/proc')
        .filter((entry) => /^\d+$/.test(entry))
        .map((pid) => systemSources.readFile(`/proc/${pid}/comm`)?.trim() ?? '')
        .filter((name) => name !== '');
    } catch {
      return [];
    }
  },
};

interface DpkgEntry {
  status: string;
  version: string | null;
}

/**
 * The entry dpkg keeps for one package. A multi-arch package can have one
 * stanza per architecture; an installed one wins over a leftover.
 */
export function findDpkgEntry(statusFile: string, name: string): DpkgEntry | null {
  let found: DpkgEntry | null = null;
  for (const stanza of statusFile.split(/\n\s*\n/)) {
    if (stanza.match(/^Package: (.+)$/m)?.[1].trim() !== name) continue;
    const entry = {
      status: stanza.match(/^Status: (.+)$/m)?.[1].trim() ?? 'unknown',
      version: stanza.match(/^Version: (.+)$/m)?.[1].trim() ?? null,
    };
    if (entry.status === INSTALLED) return entry;
    found ??= entry;
  }
  return found;
}

function serviceDirectories(env: NodeJS.ProcessEnv): string[] {
  const dataDirs = (env.XDG_DATA_DIRS || '/usr/local/share:/usr/share').split(':');
  return [...new Set([...dataDirs, '/usr/share'])].filter((dir) => dir !== '');
}

export function readAccessibilityFacts(sources: FactSources = systemSources): AccessibilityFacts {
  const dpkg = sources.readFile(DPKG_STATUS);
  const atspi = dpkg === null ? undefined : findDpkgEntry(dpkg, PACKAGE);
  const hiDay = dpkg === null ? null : findDpkgEntry(dpkg, HI_DAY_PACKAGE);

  let install: InstallKind = 'unknown';
  // AppImage's runtime sets this, and the side-car inherits the app's env.
  if (sources.env.APPIMAGE) install = 'appimage';
  else if (hiDay?.status === INSTALLED) install = 'deb';

  return {
    install,
    packageStatus: atspi === undefined ? undefined : (atspi?.status ?? null),
    packageVersion: atspi?.version ?? null,
    serviceFile: serviceDirectories(sources.env).some((dir) =>
      sources.exists(`${dir}/${SERVICE_FILE}`),
    ),
    launcherRunning: sources.processNames().some((name) => name.startsWith(LAUNCHER_COMM)),
  };
}

/** Errors arrive as `unknown` from a `catch`; name one without stringifying an object. */
function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : JSON.stringify(error) ?? String(error);
}

/** The D-Bus error name when there is one, else the message's first line. */
function shortError(error: unknown): string {
  const type = (error as { type?: unknown })?.type;
  if (typeof type === 'string') return type.replace('org.freedesktop.DBus.Error.', '');
  // The bindings error's first line ends by introducing a list of paths.
  const firstLine = describeError(error).split('\n')[0].trim().replace(/\s*Tried:$/, '');
  return firstLine.length > 120 ? `${firstLine.slice(0, 119)}…` : firstLine;
}

/**
 * `org.a11y.Bus` is D-Bus *activatable* — asking for its address starts
 * `at-spi-bus-launcher` on demand — so an unknown name means no session
 * service file for it, which on its own doesn't say why.
 */
export function serviceMissing(error: unknown): boolean {
  const type = (error as { type?: unknown })?.type;
  if (typeof type === 'string') {
    return (
      type === 'org.freedesktop.DBus.Error.ServiceUnknown' ||
      type === 'org.freedesktop.DBus.Error.NameHasNoOwner'
    );
  }
  return /ServiceUnknown|NameHasNoOwner|not provided by any \.service files/.test(
    describeError(error),
  );
}

/** No session bus at all: nothing on it could be reached, a11y included. */
function sessionBusUnreachable(error: unknown): boolean {
  return /DBUS_SESSION_BUS_ADDRESS|session bus|ENOENT|ECONNREFUSED/i.test(describeError(error));
}

/**
 * dbus-next opens an abstract socket (`unix:abstract=…`, what at-spi2-core
 * 2.36 on Ubuntu 20.04 hands out) only through the native `usocket` addon,
 * and its build is not shipped, so requiring it throws this.
 */
function abstractSocketUnsupported(error: unknown): boolean {
  return /Could not locate the bindings file|usocket|uwrap\.node/.test(describeError(error));
}

/** abstract-bus-relay.ts could not run: systemd-stdio-bridge is missing. */
function stdioBridgeMissing(error: unknown): boolean {
  return (error as { name?: unknown })?.name === 'AbstractBusUnreachableError';
}

function describeFacts(facts: AccessibilityFacts, error: unknown): string {
  const pkg =
    facts.packageStatus === undefined
      ? 'no dpkg'
      : facts.packageStatus === null
        ? 'not installed'
        : [facts.packageStatus, facts.packageVersion].filter(Boolean).join(' ');
  return (
    `[install: ${facts.install}; at-spi2-core: ${pkg}; ` +
    `service file: ${facts.serviceFile ? 'yes' : 'no'}; ` +
    `launcher running: ${facts.launcherRunning ? 'yes' : 'no'}; ` +
    `error: ${shortError(error)}]`
  );
}

/**
 * dpkg's three-word status read as what it means here. Removed packages
 * leave a record behind ("deinstall ok config-files"), and an install cut
 * short — a `.deb` update whose dependency step never ran — stops at
 * "install ok unpacked" or "half-configured".
 */
export function packageState(status: string | null): 'installed' | 'partial' | 'absent' {
  if (status === null) return 'absent';
  if (status === INSTALLED) return 'installed';
  if (/\b(not-installed|config-files)$/.test(status) || !status.startsWith('install')) {
    return 'absent';
  }
  return 'partial';
}

function headline(error: unknown, facts: AccessibilityFacts): string {
  const off = 'Website tracking is off: ';

  if (stdioBridgeMissing(error)) {
    return (
      `${off}this computer's accessibility service uses an abstract socket (as on Ubuntu 20.04), ` +
      "which Hi Day reaches through systemd-stdio-bridge, and that program isn't installed. " +
      'It ships with systemd; reinstalling the systemd package restores it.'
    );
  }
  if (abstractSocketUnsupported(error)) {
    return (
      `${off}this computer's accessibility service uses a connection type (an abstract socket, ` +
      "as on Ubuntu 20.04) that this version of Hi Day can't open. " +
      'It needs a Hi Day update; nothing on the computer needs changing.'
    );
  }
  if (sessionBusUnreachable(error)) {
    return (
      `${off}the desktop session bus could not be reached. This usually means Hi Day was ` +
      'started outside the desktop session. Quit it and open it again from the applications menu.'
    );
  }
  if (!serviceMissing(error)) {
    return `${off}the accessibility service could not be reached. Sign out and back in; if it persists, report this.`;
  }

  // index.ts keeps retrying, so nobody has to restart anything afterwards.
  const restart = 'and website tracking turns on by itself within a minute.';
  const startedItself =
    "Hi Day tried starting it itself and keeps retrying; if it stays off, sign out and back in.";
  if (facts.packageStatus === undefined) {
    return facts.serviceFile
      ? `${off}the accessibility service (at-spi2-core) is installed but this session can't start it. ${startedItself}`
      : `${off}the accessibility service (at-spi2-core) is not installed. Install it with the system's package manager ${restart}`;
  }
  const state = packageState(facts.packageStatus);
  if (state === 'absent') {
    return facts.install === 'appimage'
      ? `${off}at-spi2-core is not installed, and the AppImage version of Hi Day can't install it. ` +
          `Install Hi Day from the .deb package instead (it adds at-spi2-core), or run \`sudo apt install at-spi2-core\`, ${restart}`
      : `${off}at-spi2-core is not installed. Run \`sudo apt install at-spi2-core\` (or reinstall Hi Day from the .deb package), ${restart}`;
  }
  if (state === 'partial') {
    return `${off}at-spi2-core is only partly installed ("${facts.packageStatus}"). Run \`sudo apt-get install -f\`, ${restart}`;
  }
  if (!facts.serviceFile) {
    return `${off}at-spi2-core is installed but its service file (org.a11y.Bus.service) is missing. Run \`sudo apt install --reinstall at-spi2-core\`, ${restart}`;
  }
  return `${off}at-spi2-core is installed but this session can't start it. ${startedItself}`;
}

/**
 * One line for the Devices page: what to do, then the facts it was decided
 * from, so a case none of these covers can still be worked out remotely.
 * Kept within what the server accepts — a longer detail would get the whole
 * heartbeat rejected, and the device would read as offline.
 */
export function diagnoseAccessibilityFailure(error: unknown, facts: AccessibilityFacts): string {
  const detail = `${headline(error, facts)} ${describeFacts(facts, error)}`;
  return detail.length > MAX_DETAIL_LENGTH ? `${detail.slice(0, MAX_DETAIL_LENGTH - 1)}…` : detail;
}

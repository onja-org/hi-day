import { describe, expect, it } from 'vitest';
import {
  MAX_DETAIL_LENGTH,
  diagnoseAccessibilityFailure,
  findDpkgEntry,
  packageState,
  readAccessibilityFacts,
  type AccessibilityFacts,
  type FactSources,
} from '../a11y-diagnosis';

/** What dbus-next raises when nothing can activate the name. */
const serviceUnknown = Object.assign(
  new Error('The name org.a11y.Bus was not provided by any .service files'),
  { type: 'org.freedesktop.DBus.Error.ServiceUnknown' },
);

/** What requiring dbus-next's `usocket` raises in the packaged app (Ubuntu 20.04). */
const missingBindings = new Error(
  'Could not locate the bindings file. Tried:\n' +
    Array.from(
      { length: 8 },
      (_, i) => ` → /opt/Hi Day/resources/app.asar/node_modules/usocket/build/${i}/uwrap.node`,
    ).join('\n'),
);

function dpkgStanza(name: string, status: string, version = '1.0'): string {
  return `Package: ${name}\nStatus: ${status}\nPriority: optional\nVersion: ${version}\n`;
}

function sources(overrides: Partial<FactSources> & { files?: Record<string, string> } = {}): FactSources {
  const files = overrides.files ?? {};
  return {
    env: overrides.env ?? {},
    readFile: overrides.readFile ?? ((path) => files[path] ?? null),
    exists: overrides.exists ?? ((path) => path in files),
    processNames: overrides.processNames ?? (() => []),
  };
}

const SERVICE = '/usr/share/dbus-1/services/org.a11y.Bus.service';

const facts = (overrides: Partial<AccessibilityFacts> = {}): AccessibilityFacts => ({
  install: 'deb',
  packageStatus: 'install ok installed',
  packageVersion: '2.44.0-3',
  serviceFile: true,
  launcherRunning: false,
  ...overrides,
});

describe('reading dpkg status', () => {
  const status = [
    dpkgStanza('libatspi2.0-0', 'install ok installed', '2.44.0-3'),
    dpkgStanza('at-spi2-core', 'deinstall ok config-files', '2.36.0-2'),
    dpkgStanza('hiday', 'install ok installed', '0.4.4'),
  ].join('\n');

  it('finds the named package, not one whose name contains it', () => {
    expect(findDpkgEntry(status, 'at-spi2-core')).toEqual({
      status: 'deinstall ok config-files',
      version: '2.36.0-2',
    });
  });

  it('prefers the installed architecture of a multi-arch package', () => {
    const multiArch = [
      dpkgStanza('at-spi2-core', 'deinstall ok config-files', '2.44.0-3'),
      dpkgStanza('at-spi2-core', 'install ok installed', '2.44.0-3'),
    ].join('\n');
    expect(findDpkgEntry(multiArch, 'at-spi2-core')?.status).toBe('install ok installed');
  });

  it('returns null for a package dpkg has never seen', () => {
    expect(findDpkgEntry(status, 'gnome-shell')).toBeNull();
  });

  it('reads a removed package as absent and a cut-short install as partial', () => {
    expect(packageState('install ok installed')).toBe('installed');
    expect(packageState('deinstall ok config-files')).toBe('absent');
    expect(packageState('purge ok not-installed')).toBe('absent');
    expect(packageState(null)).toBe('absent');
    expect(packageState('install ok unpacked')).toBe('partial');
    expect(packageState('install ok half-configured')).toBe('partial');
  });
});

describe('gathering the facts on the machine', () => {
  const dpkg = (atspiStatus: string | null): string =>
    [
      dpkgStanza('hiday', 'install ok installed', '0.4.5'),
      ...(atspiStatus ? [dpkgStanza('at-spi2-core', atspiStatus, '2.44.0-3')] : []),
    ].join('\n');

  it('recognises a .deb install with the package, service file and launcher present', () => {
    const read = readAccessibilityFacts(
      sources({
        files: { '/var/lib/dpkg/status': dpkg('install ok installed'), [SERVICE]: '' },
        processNames: () => ['systemd', 'at-spi-bus-laun', 'gnome-shell'],
      }),
    );
    expect(read).toEqual({
      install: 'deb',
      packageStatus: 'install ok installed',
      packageVersion: '2.44.0-3',
      serviceFile: true,
      launcherRunning: true,
    });
  });

  it('recognises an AppImage from its environment, whatever dpkg says', () => {
    const read = readAccessibilityFacts(
      sources({
        env: { APPIMAGE: '/home/a/Downloads/hiday-linux-x86_64.AppImage' },
        files: { '/var/lib/dpkg/status': dpkg(null) },
      }),
    );
    expect(read.install).toBe('appimage');
    expect(read.packageStatus).toBeNull();
    expect(read.serviceFile).toBe(false);
  });

  it('leaves the package unknown on a machine without dpkg', () => {
    const read = readAccessibilityFacts(sources({ files: { [SERVICE]: '' } }));
    expect(read.install).toBe('unknown');
    expect(read.packageStatus).toBeUndefined();
    expect(read.serviceFile).toBe(true);
  });

  it('looks for the service file in every XDG data directory', () => {
    const read = readAccessibilityFacts(
      sources({
        env: { XDG_DATA_DIRS: '/opt/custom/share' },
        files: { '/opt/custom/share/dbus-1/services/org.a11y.Bus.service': '' },
      }),
    );
    expect(read.serviceFile).toBe(true);
  });
});

/**
 * One message used to cover every cause, and it told people to install a
 * package. Two Onja machines on Ubuntu 22.04 never recorded a website, and
 * nothing on the Devices page said whether the package was missing, half
 * installed, or not the problem at all.
 */
describe('what the Devices page is told', () => {
  it('reproduces the Ubuntu 22.04 case: removed package on a .deb install', () => {
    const detail = diagnoseAccessibilityFailure(
      serviceUnknown,
      facts({ packageStatus: 'deinstall ok config-files', serviceFile: false }),
    );
    expect(detail).toContain('at-spi2-core is not installed');
    expect(detail).toContain('sudo apt install at-spi2-core');
    expect(detail).toContain('error: ServiceUnknown');
  });

  it('points an AppImage at the .deb, which installs the package', () => {
    const detail = diagnoseAccessibilityFailure(
      serviceUnknown,
      facts({ install: 'appimage', packageStatus: null, serviceFile: false }),
    );
    expect(detail).toContain("AppImage version of Hi Day can't install it");
    expect(detail).toContain('.deb package');
  });

  it('asks to finish an install a .deb update left half done', () => {
    const detail = diagnoseAccessibilityFailure(
      serviceUnknown,
      facts({ packageStatus: 'install ok unpacked', serviceFile: true }),
    );
    expect(detail).toContain('only partly installed');
    expect(detail).toContain('sudo apt-get install -f');
  });

  it('asks for a reinstall when the package is there but its service file is not', () => {
    const detail = diagnoseAccessibilityFailure(serviceUnknown, facts({ serviceFile: false }));
    expect(detail).toContain('service file (org.a11y.Bus.service) is missing');
    expect(detail).toContain('--reinstall');
  });

  it('does not send anyone to the package manager when the package is fine', () => {
    const detail = diagnoseAccessibilityFailure(serviceUnknown, facts());
    expect(detail).toContain("installed but this session can't start it");
    expect(detail).not.toContain('apt install');
  });

  it('names the Ubuntu 20.04 abstract-socket gap instead of blaming the machine', () => {
    const detail = diagnoseAccessibilityFailure(missingBindings, facts({ launcherRunning: true }));
    expect(detail).toContain('abstract socket');
    expect(detail).toContain('nothing on the computer needs changing');
    expect(detail).not.toContain('apt');
    expect(detail).toMatch(/error: Could not locate the bindings file\.\]$/);
  });

  it('names the real problem when there is no session bus to ask', () => {
    const detail = diagnoseAccessibilityFailure(
      new Error('DBUS_SESSION_BUS_ADDRESS is not set'),
      facts(),
    );
    expect(detail).toContain('desktop session bus');
    expect(detail).not.toContain('apt install');
  });

  it('reports an unrecognised failure with its error rather than guessing', () => {
    const detail = diagnoseAccessibilityFailure(new Error('Connection timed out'), facts());
    expect(detail).not.toContain('apt install');
    expect(detail).toContain('error: Connection timed out');
  });

  it('ends with the facts it decided from', () => {
    const detail = diagnoseAccessibilityFailure(serviceUnknown, facts({ launcherRunning: true }));
    expect(detail).toMatch(
      /\[install: deb; at-spi2-core: install ok installed 2\.44\.0-3; service file: yes; launcher running: yes; error: ServiceUnknown\]$/,
    );
  });

  /** The server rejects the whole heartbeat over this, and the device reads as offline. */
  it('stays within what the server accepts, even for a long error', () => {
    const cases: [unknown, AccessibilityFacts][] = [
      [missingBindings, facts()],
      [new Error('x'.repeat(2_000)), facts()],
      [serviceUnknown, facts({ install: 'appimage', packageStatus: null, serviceFile: false })],
      [serviceUnknown, facts({ packageStatus: `install ok ${'y'.repeat(600)}` })],
    ];
    for (const [error, f] of cases) {
      expect(diagnoseAccessibilityFailure(error, f).length).toBeLessThanOrEqual(MAX_DETAIL_LENGTH);
    }
  });
});

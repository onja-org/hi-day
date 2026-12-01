import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import dbus from 'dbus-next';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AbstractBusRelay,
  STDIO_BRIDGE_PATHS,
  findStdioBridge,
  isAbstractAddress,
} from '../abstract-bus-relay';
import { diagnoseAccessibilityFailure } from '../a11y-diagnosis';
import { AbstractBusUnreachableError } from '../abstract-bus-relay';

describe('telling an abstract bus address apart', () => {
  it('recognises at-spi2-core 2.36’s abstract address', () => {
    expect(isAbstractAddress('unix:abstract=/tmp/dbus-IhFky59C4c,guid=cce2613e')).toBe(true);
  });

  it('leaves path and tcp addresses to dbus-next', () => {
    expect(isAbstractAddress('unix:path=/run/user/1000/at-spi/bus_0,guid=790c711e')).toBe(false);
    expect(isAbstractAddress('tcp:host=localhost,port=1234')).toBe(false);
  });

  it('only relays when no entry of a list can be opened directly', () => {
    expect(isAbstractAddress('unix:abstract=/tmp/x;unix:path=/run/bus')).toBe(false);
  });

  it('finds systemd-stdio-bridge where systemd installs it', () => {
    expect(findStdioBridge((path) => path === STDIO_BRIDGE_PATHS[1])).toBe(STDIO_BRIDGE_PATHS[1]);
    expect(findStdioBridge(() => false)).toBeNull();
  });

  it('says what is missing when the bridge is not there', () => {
    const detail = diagnoseAccessibilityFailure(
      new AbstractBusUnreachableError('unix:abstract=/tmp/dbus-x'),
      {
        install: 'deb',
        packageStatus: 'install ok installed',
        packageVersion: '2.36.0-2',
        serviceFile: true,
        launcherRunning: true,
      },
    );
    expect(detail).toContain('systemd-stdio-bridge');
    expect(detail).not.toContain('apt install at-spi2-core');
  });
});

/**
 * Against a real dbus-daemon listening on an abstract socket, as Ubuntu
 * 20.04's accessibility bus does. Electron 33 can't open one itself (its
 * libuv 1.46 gets the name length wrong, so the daemon refuses), and
 * dbus-next's own way needs an addon that isn't built — before the relay,
 * website tracking never started on those machines.
 */
const bridge = findStdioBridge();
const canRun =
  process.platform === 'linux' && existsSync('/usr/bin/dbus-daemon') && bridge !== null;

describe.skipIf(!canRun)('reaching an abstract-socket bus through the relay', () => {
  let daemon: ChildProcess | null = null;
  let relay: AbstractBusRelay | null = null;
  let bus: dbus.MessageBus | null = null;
  let runtimeDir: string | null = null;

  afterEach(() => {
    bus?.disconnect();
    relay?.close();
    daemon?.kill();
    if (runtimeDir) rmSync(runtimeDir, { recursive: true, force: true });
    bus = relay = daemon = runtimeDir = null;
  });

  async function connect(): Promise<{ address: string; socketPath: string }> {
    daemon = spawn('/usr/bin/dbus-daemon', [
      '--session',
      '--nofork',
      '--print-address',
      `--address=unix:abstract=/tmp/hiday-relay-test-${process.pid}-${Date.now()}`,
    ]);
    const address = await new Promise<string>((resolve, reject) => {
      daemon!.stdout!.once('data', (chunk: Buffer) => resolve(chunk.toString().trim()));
      daemon!.once('error', reject);
    });
    runtimeDir = mkdtempSync(join(tmpdir(), 'hiday-relay-'));
    relay = new AbstractBusRelay(address, bridge!, runtimeDir);
    const relayAddress = await relay.start();
    bus = dbus.sessionBus({ busAddress: relayAddress });
    bus.on('error', () => undefined);
    return { address, socketPath: relayAddress.slice('unix:path='.length) };
  }

  const callDbus = (member: string, signature?: string, body?: unknown[]): Promise<dbus.Message | null> =>
    bus!.call(
      new dbus.Message({
        destination: 'org.freedesktop.DBus',
        path: '/org/freedesktop/DBus',
        interface: 'org.freedesktop.DBus',
        member,
        ...(signature ? { signature, body } : {}),
      }),
    );

  it('answers calls, under the name the bus knows this connection by', async () => {
    await connect();
    const names = (await callDbus('ListNames'))?.body[0] as string[];
    expect(names).toContain('org.freedesktop.DBus');
    // The registry checks its listener list against this name (dbus-next
    // sets it but leaves it out of its types, as in atspi.ts).
    const uniqueName = (bus as unknown as { name: string | null }).name;
    expect(names).toContain(uniqueName);
  });

  it('passes signals through, which is how window changes arrive', async () => {
    const { address } = await connect();
    await callDbus('AddMatch', 's', ["type='signal',interface='org.hiday.Test',member='Ping'"]);
    const received = new Promise<string>((resolve) => {
      bus!.on('message', (message: dbus.Message) => {
        if (message.interface === 'org.hiday.Test') resolve(message.member ?? '');
      });
    });
    execFile('dbus-send', [`--bus=${address}`, '--type=signal', '/org/hiday/Test', 'org.hiday.Test.Ping']);
    await expect(received).resolves.toBe('Ping');
  });

  it('keeps its socket private and removes it on close', async () => {
    const { socketPath } = await connect();
    expect(statSync(socketPath).mode & 0o777).toBe(0o600);
    bus!.disconnect();
    bus = null;
    relay!.close();
    expect(existsSync(socketPath)).toBe(false);
  });
});

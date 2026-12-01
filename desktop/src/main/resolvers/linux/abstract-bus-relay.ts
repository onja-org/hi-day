import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, unlinkSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Reaches a D-Bus bus that listens on an *abstract* unix socket.
 *
 * at-spi2-core before 2.44 (Ubuntu 20.04's 2.36) puts the accessibility bus
 * on `unix:abstract=/tmp/dbus-…`, and nothing in this build can open one:
 *
 * - dbus-next opens abstract sockets only through its native `usocket`
 *   addon, which is not built (`usocket: false` in pnpm-workspace.yaml —
 *   it would not compile on the Windows build machine), so it throws
 *   "Could not locate the bindings file".
 * - Node can name an abstract socket itself (a path starting with NUL), but
 *   Electron 33's libuv 1.46 counts the name's length differently from
 *   dbus-daemon, so the connection is refused (ECONNREFUSED) — only
 *   libuv 1.48+ agrees with it.
 *
 * Either way website tracking could never start on those machines. So this
 * listens on an ordinary path socket, which dbus-next opens in plain
 * JavaScript, and hands each connection to `systemd-stdio-bridge` — part of
 * systemd, written for exactly this: carrying a D-Bus connection over
 * stdin/stdout to a bus address it opens itself. The bridge answers Hello
 * with its own name on the real bus, so the registry's listener list names
 * this connection as dbus-next knows it, and signals pass through.
 *
 * The socket lives in the user's runtime directory (mode 0700 by
 * definition), is itself 0600, and is removed when the relay closes.
 */

export const STDIO_BRIDGE_PATHS = [
  '/usr/bin/systemd-stdio-bridge',
  '/lib/systemd/systemd-stdio-bridge',
  '/usr/lib/systemd/systemd-stdio-bridge',
];

export function isAbstractAddress(address: string): boolean {
  return address.split(';').every((entry) => /^unix:(.*,)?abstract=/.test(entry));
}

export function findStdioBridge(exists: (path: string) => boolean = existsSync): string | null {
  return STDIO_BRIDGE_PATHS.find((path) => exists(path)) ?? null;
}

/** Thrown when an abstract bus can't be reached because the bridge is missing. */
export class AbstractBusUnreachableError extends Error {
  constructor(address: string) {
    super(
      `The bus at ${address} is an abstract socket, and systemd-stdio-bridge, needed to reach it, was not found.`,
    );
    this.name = 'AbstractBusUnreachableError';
  }
}

let relayCount = 0;

export class AbstractBusRelay {
  private server: Server | null = null;
  private readonly socketPath: string;
  private readonly children = new Set<ChildProcess>();
  private readonly connections = new Set<Socket>();
  private readonly removeOnExit = (): void => this.removeSocketFile();

  constructor(
    private readonly targetAddress: string,
    private readonly bridgePath: string,
    runtimeDir: string = process.env.XDG_RUNTIME_DIR || tmpdir(),
    private readonly spawnBridge: typeof spawn = spawn,
  ) {
    relayCount += 1;
    this.socketPath = join(runtimeDir, `hiday-a11y-relay-${process.pid}-${relayCount}.sock`);
  }

  /** Starts listening; resolves with the address dbus-next should use instead. */
  start(): Promise<string> {
    this.removeSocketFile();
    const server = createServer((connection) => this.carry(connection));
    this.server = server;
    process.once('exit', this.removeOnExit);
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.socketPath, () => {
        server.off('error', reject);
        try {
          chmodSync(this.socketPath, 0o600);
        } catch {
          // The runtime directory is already private to this user.
        }
        resolve(`unix:path=${this.socketPath}`);
      });
    });
  }

  close(): void {
    for (const connection of this.connections) connection.destroy();
    for (const child of this.children) child.kill();
    this.server?.close();
    this.server = null;
    this.removeSocketFile();
    process.off('exit', this.removeOnExit);
  }

  private carry(connection: Socket): void {
    const child = this.spawnBridge(this.bridgePath, [`--bus-path=${this.targetAddress}`], {
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    this.children.add(child);
    this.connections.add(connection);
    const end = (): void => {
      this.children.delete(child);
      this.connections.delete(connection);
      connection.destroy();
      child.kill();
    };
    child.on('error', end);
    child.on('exit', end);
    connection.on('close', end);
    connection.on('error', end);
    child.stdin?.on('error', end);
    if (child.stdin && child.stdout) {
      connection.pipe(child.stdin);
      child.stdout.pipe(connection);
    } else {
      end();
    }
  }

  private removeSocketFile(): void {
    try {
      unlinkSync(this.socketPath);
    } catch {
      // Not there.
    }
  }
}

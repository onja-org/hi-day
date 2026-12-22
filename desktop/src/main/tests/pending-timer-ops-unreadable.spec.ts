import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimeEntry } from '../api-client';
import { PendingTimerOps, salvageQueue, type QueueSealer } from '../pending-timer-ops';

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

function client(answer: unknown = offline) {
  return {
    pauseTimer: vi.fn(() => Promise.resolve(answer)),
    stopTimer: vi.fn(() => Promise.resolve(answer)),
    startTimer: vi.fn(() => Promise.resolve(answer)),
    switchTimer: vi.fn(() => Promise.resolve(answer)),
  };
}

const earlierStart = {
  type: 'start',
  at: '2026-10-09T07:00:00.000Z',
  projectId: 'p1',
  taskId: null,
  opId: 'earlier',
};

/**
 * A queue file that is there but can't be read — held by antivirus, a
 * disk error — holds somebody's hours. It used to read as empty, and the
 * next start or stop wrote over it.
 */
describe('PendingTimerOps when its file cannot be read', () => {
  let dir: string;
  let file: string;
  let clock: number;
  const queue = () => new PendingTimerOps(dir, undefined, { now: () => clock });

  /** A directory where the file should be: every read fails, as a held file's does. */
  const makeUnreadable = () => mkdirSync(file);
  const makeReadable = (ops: unknown[]) => {
    rmSync(file, { recursive: true, force: true });
    writeFileSync(file, JSON.stringify(ops));
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pending-ops-unreadable-'));
    file = join(dir, 'pending-timer-ops.json');
    clock = 1_000_000;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('never writes over it, and keeps what is queued meanwhile', async () => {
    makeUnreadable();
    const ops = queue();
    ops.remember(entry);

    await ops.pause('t', client() as never);

    expect(statSync(file).isDirectory()).toBe(true);
    expect(ops.load()).toMatchObject([{ type: 'stop', entryId: 'e1' }]);
  });

  it('counts as still having something to send', () => {
    makeUnreadable();

    expect(queue().hasPending()).toBe(true);
  });

  it('sends nothing until the file can be read, so no stop goes before its start', async () => {
    makeUnreadable();
    const ops = queue();
    ops.remember(entry);
    await ops.pause('t', client() as never);
    const server = client({ ok: true, data: entry });

    const result = await ops.flush('t', server as never);

    expect(result.settled).toBe(false);
    expect(server.stopTimer).not.toHaveBeenCalled();
    expect(server.startTimer).not.toHaveBeenCalled();
  });

  it('puts the file first and the new actions after, once it can be read', async () => {
    makeUnreadable();
    const ops = queue();
    ops.remember(entry);
    await ops.pause('t', client() as never);

    makeReadable([earlierStart]);
    clock += 5_000;

    expect(ops.load()).toMatchObject([
      { type: 'start', opId: 'earlier' },
      { type: 'stop', entryId: 'e1' },
    ]);
    expect(JSON.parse(readFileSync(file, 'utf-8'))).toMatchObject([
      { opId: 'earlier' },
      { type: 'stop', entryId: 'e1' },
    ]);
  });

  it('does not try the file again on every call while it is unreadable', () => {
    makeUnreadable();
    const ops = queue();
    ops.load();

    makeReadable([earlierStart]);

    expect(ops.load()).toEqual([]);
    clock += 5_000;
    expect(ops.load()).toMatchObject([{ opId: 'earlier' }]);
  });

  it('keeps a garbled file on disk rather than writing over it', async () => {
    writeFileSync(file, '[{"type":"start","at":"2026-10-09T07:0');
    const ops = queue();
    ops.remember(entry);

    await ops.pause('t', client() as never);

    const aside = readdirSync(dir).find((name) =>
      name.startsWith('pending-timer-ops.json.set-aside-'),
    );
    expect(aside).toBeDefined();
    expect(readFileSync(join(dir, aside!), 'utf-8')).toContain('"type":"start"');
    expect(ops.load()).toMatchObject([{ type: 'stop', entryId: 'e1' }]);
  });

  it('leaves no temporary file behind after a save', async () => {
    const ops = queue();
    ops.remember(entry);

    await ops.pause('t', client() as never);

    expect(existsSync(file)).toBe(true);
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });
  it('keeps what is queued meanwhile in a file beside it, so a restart still has it', async () => {
    makeUnreadable();
    const ops = queue();
    ops.remember(entry);
    await ops.pause('t', client() as never);

    expect(JSON.parse(readFileSync(`${file}.meanwhile`, 'utf-8'))).toMatchObject([
      { type: 'stop', entryId: 'e1' },
    ]);

    makeReadable([earlierStart]);
    const relaunched = queue();
    expect(relaunched.load()).toMatchObject([
      { type: 'start', opId: 'earlier' },
      { type: 'stop', entryId: 'e1' },
    ]);
    expect(existsSync(`${file}.meanwhile`)).toBe(false);
    expect(JSON.parse(readFileSync(file, 'utf-8'))).toHaveLength(2);
  });

  it('seals the file beside it when the queue is sealed', async () => {
    const sealer: QueueSealer = {
      available: () => true,
      seal: (text) => Buffer.from('SEALED:' + Buffer.from(text).toString('base64')),
      open: (data) => {
        const raw = data.toString('utf-8');
        if (!raw.startsWith('SEALED:')) throw new Error('not sealed by us');
        return Buffer.from(raw.slice(7), 'base64').toString('utf-8');
      },
    };
    const sealedFile = join(dir, 'pending-timer-ops.dat');
    new PendingTimerOps(dir, undefined, { sealer }).load();
    mkdirSync(sealedFile);
    const ops = new PendingTimerOps(dir, undefined, { sealer, now: () => clock });
    ops.remember(entry);
    await ops.pause('t', client() as never);

    const beside = readFileSync(`${sealedFile}.meanwhile`, 'utf-8');
    expect(beside.startsWith('SEALED:')).toBe(true);
    expect(beside).not.toContain('"stop"');
    // A restart while the queue file is still held has them too.
    expect(new PendingTimerOps(dir, undefined, { sealer }).load()).toMatchObject([
      { type: 'stop', entryId: 'e1' },
    ]);
    rmSync(sealedFile, { recursive: true });
    expect(new PendingTimerOps(dir, undefined, { sealer }).load()).toMatchObject([
      { type: 'stop', entryId: 'e1' },
    ]);
  });

  it('sends every complete action in a file an older version cut short, and keeps the original', () => {
    const cut = JSON.stringify([earlierStart, { ...earlierStart, opId: 'second' }]).slice(0, -20);
    writeFileSync(file, cut);

    expect(queue().load()).toMatchObject([{ opId: 'earlier' }]);
    expect(JSON.parse(readFileSync(file, 'utf-8'))).toMatchObject([{ opId: 'earlier' }]);
    const aside = readdirSync(dir).find((name) => name.startsWith('pending-timer-ops.json.set-aside-'));
    expect(readFileSync(join(dir, aside!), 'utf-8')).toBe(cut);
  });
});

describe('salvageQueue', () => {
  it('keeps the complete actions before a cut, strings with braces included', () => {
    const ops = [
      { type: 'start', at: 'a', projectId: 'p{1}', taskId: null, opId: 'one' },
      { type: 'stop', at: 'b', entryId: 'e"}', opId: 'two' },
      { type: 'start', at: 'c', projectId: 'p1', taskId: null, opId: 'three' },
    ];
    const text = JSON.stringify(ops);

    expect(salvageQueue(text.slice(0, text.indexOf('three') - 5))).toEqual(ops.slice(0, 2));
    expect(salvageQueue('')).toEqual([]);
    expect(salvageQueue('[{"type":"sta')).toEqual([]);
  });
});

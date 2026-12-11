import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimeEntry } from '../api-client';
import { PendingTimerOps } from '../pending-timer-ops';
import type { RunningEntryStore } from '../pending-timer-ops';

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
const ok = { ok: true as const, data: entry };

function client(overrides: Record<string, unknown> = {}) {
  return {
    pauseTimer: vi.fn(() => Promise.resolve(offline)),
    stopTimer: vi.fn(() => Promise.resolve(offline)),
    startTimer: vi.fn(() => Promise.resolve(offline)),
    switchTimer: vi.fn(() => Promise.resolve(offline)),
    ...overrides,
  } as never;
}

/** Stands in for the offline cache: a running entry that outlives the process. */
function diskBackedStore(): RunningEntryStore {
  let held: TimeEntry | null = null;
  return {
    read: () => held,
    write: (next) => {
      held = next;
    },
  };
}

describe('PendingTimerOps', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pending-ops-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('pauses offline: reports the entry ended and queues a stop', async () => {
    const ops = new PendingTimerOps(dir);
    ops.remember(entry);

    const result = await ops.pause('t', client());

    expect(result.ok && result.data.endedAt).toBeTruthy();
    expect(new PendingTimerOps(dir).load()).toEqual([
      {
        type: 'stop',
        at: expect.any(String) as string,
        opId: expect.any(String) as string,
        entryId: 'e1',
      },
    ]);
  });

  // A machine whose clock runs ahead of the server's: a stop stamped with
  // that clock reached the server dated in the future and was refused, and
  // the timer kept running after the person stopped it.
  describe('with a clock running ahead of the server', () => {
    const SERVER_NOW = '2026-10-09T10:00:00.000Z';
    const serverNow = () => SERVER_NOW;

    it("stamps an offline pause with the server's time and replays it", async () => {
      const ops = new PendingTimerOps(dir, undefined, { serverNow });
      ops.remember(entry);

      await ops.pause('t', client());
      expect(ops.load()).toMatchObject([{ type: 'stop', at: SERVER_NOW }]);

      const stopTimer = vi.fn(() => Promise.resolve(ok));
      await ops.flush('t', client({ stopTimer }));
      expect(stopTimer).toHaveBeenCalledWith('t', SERVER_NOW, expect.any(String), 'e1');
    });

    it("stamps an offline start, switch and durable pause with the server's time", async () => {
      const ops = new PendingTimerOps(dir, undefined, { serverNow });

      await ops.start('t', 'p1', null, client());
      await ops.switchTo('t', 'p2', null, client());
      await ops.pauseDurably('t', client());

      expect(ops.load().map((op) => op.at)).toEqual([
        SERVER_NOW,
        SERVER_NOW,
        SERVER_NOW,
        SERVER_NOW,
      ]);
    });

    it('leaves a time the caller chose as it was', async () => {
      const ops = new PendingTimerOps(dir, undefined, { serverNow });
      ops.remember(entry);

      await ops.stopAt('t', client(), '2026-10-09T09:30:00.000Z');

      expect(ops.load()).toMatchObject([{ at: '2026-10-09T09:30:00.000Z' }]);
    });
  });

  // The lid closes while the fifteen-second flush is waiting on a slow
  // start (pre-launch audit, 2026-11-02). The stop written ahead must
  // reach the server, and the start's late answer must not put the entry
  // back on the clock: waking offline with the stop still queued, the app
  // trusts its own running entry, and sleep would count as work.
  describe('when the lid closes during a slow flush', () => {
    const onServer: TimeEntry = { ...entry, id: 'srv-1' };

    function slowStart() {
      let answer!: (result: { ok: true; data: TimeEntry }) => void;
      const startTimer = vi.fn(
        () => new Promise<{ ok: true; data: TimeEntry }>((resolve) => (answer = resolve)),
      );
      return { startTimer, answer: () => answer({ ok: true, data: onServer }) };
    }

    const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

    it('sends the stop and leaves nothing believed running', async () => {
      const ops = new PendingTimerOps(dir);
      await ops.start('t', 'p1', null, client());
      const { startTimer, answer } = slowStart();
      const stopTimer = vi.fn(() => Promise.resolve({ ok: true as const, data: { ...onServer, endedAt: 'x' } }));
      const online = client({ startTimer, stopTimer });

      const interval = ops.flush('t', online);
      await tick();
      const lid = ops.pauseDurably('t', online);
      await tick();
      answer();
      await Promise.all([interval, lid]);

      expect(stopTimer).toHaveBeenCalledWith('t', expect.any(String), expect.any(String), 'srv-1');
      expect(ops.load()).toEqual([]);
      expect(ops.current()).toBeNull();
    });

    // A status poll asked before the lid closed answers "running" after
    // it: main must be able to tell that answer is out of date.
    it('marks a status answer asked before the lid closed as out of date', async () => {
      const ops = new PendingTimerOps(dir);
      ops.remember(onServer);
      const mark = ops.localChangeMark();

      await ops.pauseDurably('t', client());

      expect(ops.changedSince(mark)).toBe(true);
    });

    it("does not count the server's own answers as a change", () => {
      const ops = new PendingTimerOps(dir);
      const mark = ops.localChangeMark();

      ops.remember(onServer);
      ops.remember(null);

      expect(ops.changedSince(mark)).toBe(false);
    });

    it('keeps the stop queued, and nothing running, if the server goes away again', async () => {
      const ops = new PendingTimerOps(dir);
      await ops.start('t', 'p1', null, client());
      const { startTimer, answer } = slowStart();
      const online = client({ startTimer });

      const interval = ops.flush('t', online);
      await tick();
      const lid = ops.pauseDurably('t', online);
      await tick();
      answer();
      await Promise.all([interval, lid]);

      expect(ops.load()).toMatchObject([{ type: 'stop', entryId: 'srv-1' }]);
      expect(ops.current()).toBeNull();
    });
  });

  it('does not treat a server rejection as offline', async () => {
    const ops = new PendingTimerOps(dir);
    ops.remember(entry);
    const rejected = { ...offline, status: 404 };

    const result = await ops.pause('t', client({ pauseTimer: () => Promise.resolve(rejected) }));

    expect(result.ok).toBe(false);
    expect(ops.load()).toEqual([]);
  });

  it('starts offline with a local running entry and replays the original time', async () => {
    const ops = new PendingTimerOps(dir);

    const started = await ops.start('t', 'p2', 'task', client());
    expect(started.ok && started.data.endedAt).toBeNull();
    const [op] = ops.load();
    expect(op).toMatchObject({ type: 'start', projectId: 'p2', taskId: 'task' });

    const startTimer = vi.fn(() => Promise.resolve(ok));
    expect((await ops.flush('t', client({ startTimer }))).settled).toBe(true);
    expect(startTimer).toHaveBeenCalledWith(
      't',
      'p2',
      'task',
      (op as { at: string }).at,
      (op as { opId: string }).opId,
      // A normal start reports no kept idle time.
      undefined,
    );
    expect(ops.load()).toEqual([]);
  });

  it('passes a backdated start to the server and queues it with that time offline', async () => {
    const startTimer = vi.fn(() => Promise.resolve(ok));
    await new PendingTimerOps(dir).start('t', 'p2', null, client({ startTimer }), '2026-10-09T09:00:00.000Z');
    expect(startTimer).toHaveBeenCalledWith(
      't',
      'p2',
      null,
      '2026-10-09T09:00:00.000Z',
      expect.any(String),
      undefined,
    );

    const ops = new PendingTimerOps(dir);
    await ops.start('t', 'p2', null, client(), '2026-10-09T09:00:00.000Z');
    expect(ops.load()).toEqual([
      {
        type: 'start',
        at: '2026-10-09T09:00:00.000Z',
        projectId: 'p2',
        taskId: null,
        opId: expect.any(String) as string,
        localEntryId: expect.stringMatching(/^offline-/) as string,
      },
    ]);
  });

  it('queues a pause pressed after an offline start behind it, in order', async () => {
    const ops = new PendingTimerOps(dir);
    await ops.start('t', 'p2', null, client());
    await ops.pause('t', client());

    expect(ops.load().map((op) => op.type)).toEqual(['start', 'stop']);
  });

  it('switches offline as a stop and a start at the same instant', async () => {
    const ops = new PendingTimerOps(dir);
    ops.remember(entry);

    await ops.switchTo('t', 'p2', null, client());

    const [stop, start] = ops.load();
    expect(stop.type).toBe('stop');
    expect(start).toMatchObject({ type: 'start', projectId: 'p2', at: stop.at });
  });

  it('keeps ops while still offline and drops a rejected start with its stop', async () => {
    const ops = new PendingTimerOps(dir);
    await ops.start('t', 'p2', null, client());
    await ops.pause('t', client());

    expect((await ops.flush('t', client())).settled).toBe(false);
    expect(ops.load()).toHaveLength(2);

    const rejected = { ...offline, status: 409 };
    const stopTimer = vi.fn();
    expect(
      (
        await ops.flush(
          't',
          client({ startTimer: () => Promise.resolve(rejected), stopTimer }),
        )
      ).settled,
    ).toBe(true);
    expect(stopTimer).not.toHaveBeenCalled();
  });

  it('queues and replays a start that has no project', async () => {
    const ops = new PendingTimerOps(dir);

    const result = await ops.start('t', null, null, client());

    expect(result.ok && result.data.projectId).toBeNull();
    expect(new PendingTimerOps(dir).load()).toEqual([
      {
        type: 'start',
        at: expect.any(String) as string,
        projectId: null,
        taskId: null,
        opId: expect.any(String) as string,
        localEntryId: expect.stringMatching(/^offline-/) as string,
      },
    ]);

    const startTimer = vi.fn(() => Promise.resolve(ok));
    await new PendingTimerOps(dir).flush('t', client({ startTimer }));

    expect(startTimer).toHaveBeenCalledWith(
      't',
      null,
      null,
      expect.any(String),
      expect.any(String),
      undefined,
    );
  });

  // The running entry lived in memory, so a relaunch with no connection
  // told somebody watching a ticking clock that nothing was running.
  describe('the running entry across a restart', () => {
    it('can still stop a timer started offline before the app was restarted', async () => {
      const store = diskBackedStore();
      await new PendingTimerOps(dir, store).start('t', 'p2', null, client());

      // A brand new process, same store.
      const afterRestart = new PendingTimerOps(dir, store);
      const stopped = await afterRestart.pause('t', client());

      expect(stopped.ok && stopped.data.endedAt).toBeTruthy();
      expect(afterRestart.load().map((op) => op.type)).toEqual(['start', 'stop']);
    });

    it('answers that nothing is running when nothing is', async () => {
      const result = await new PendingTimerOps(dir, diskBackedStore()).pause(
        't',
        client(),
      );

      expect(result.ok).toBe(false);
    });

    it('records what the server says is running, so a later offline stop can end it', async () => {
      const store = diskBackedStore();
      const ops = new PendingTimerOps(dir, store);

      await ops.start('t', 'p2', null, client({ startTimer: () => Promise.resolve(ok) }));

      expect(store.read()).toEqual(entry);
    });
  });

  describe('operation ids', () => {
    it('keeps the same id across replays, so a resend is not a second start', async () => {
      const ops = new PendingTimerOps(dir);
      await ops.start('t', 'p2', null, client());
      const queued = (ops.load()[0] as { opId: string }).opId;

      // First replay dies on the way out; the second sends the same id.
      await ops.flush('t', client());
      const startTimer = vi.fn(() => Promise.resolve(ok));
      await ops.flush('t', client({ startTimer }));

      expect(startTimer).toHaveBeenCalledWith(
        't',
        'p2',
        null,
        expect.any(String),
        queued,
        undefined,
      );
    });

    it('gives the stop and start of a switch ids of their own', async () => {
      const ops = new PendingTimerOps(dir);
      ops.remember(entry);

      await ops.switchTo('t', 'p2', null, client());

      const [stop, start] = ops.load() as { opId: string }[];
      expect(stop.opId).not.toBe(start.opId);
    });
  });

  // Everywhere else a poll or the crash prompt reconciles what was left
  // half-done. Here the process is about to stop existing.
  describe('ending the timer durably, for a process about to die', () => {
    it('writes the stop down before it asks the server anything', async () => {
      const ops = new PendingTimerOps(dir, diskBackedStore());
      ops.remember(entry);
      let queuedWhenAsked: unknown;
      const pauseTimer = vi.fn(() => {
        // What is on disk at the moment the network call begins — which
        // is the moment a shutdown is most likely to kill us.
        queuedWhenAsked = new PendingTimerOps(dir).load();
        return Promise.resolve(ok);
      });

      await ops.pauseDurably('t', client({ pauseTimer }));

      expect(queuedWhenAsked).toEqual([
        {
          type: 'stop',
          at: expect.any(String) as string,
          opId: expect.any(String) as string,
          entryId: 'e1',
        },
      ]);
    });

    it('ends the entry where input stopped when given a time, as a stop the server can backdate', async () => {
      const ops = new PendingTimerOps(dir, diskBackedStore());
      ops.remember(entry);
      const stopTimer = vi.fn(() => Promise.resolve(ok));
      const pauseTimer = vi.fn();
      let queuedWhenAsked: unknown;
      stopTimer.mockImplementation(() => {
        queuedWhenAsked = new PendingTimerOps(dir).load();
        return Promise.resolve(ok);
      });

      await ops.pauseDurably('t', client({ stopTimer, pauseTimer }), '2026-10-23T09:00:00.000Z');

      expect(pauseTimer).not.toHaveBeenCalled();
      expect(stopTimer).toHaveBeenCalledWith('t', '2026-10-23T09:00:00.000Z', expect.any(String), 'e1');
      expect(queuedWhenAsked).toEqual([
        {
          type: 'stop',
          at: '2026-10-23T09:00:00.000Z',
          opId: expect.any(String) as string,
          entryId: 'e1',
        },
      ]);
    });

    // The server keeps why the entry ended, so an admin can read it off
    // the timesheet. It must survive the record being queued, since the
    // reason is most often a sleep or a shutdown — exactly when the
    // network goes.
    it('sends why with a durable stop, and keeps it on the queued record', async () => {
      const ops = new PendingTimerOps(dir, diskBackedStore());
      ops.remember(entry);
      let queuedWhenAsked: unknown;
      const stopTimer = vi.fn(() => {
        queuedWhenAsked = new PendingTimerOps(dir).load();
        return Promise.resolve(ok);
      });

      await ops.pauseDurably('t', client({ stopTimer }), '2026-10-23T09:00:00.000Z', 'sleep');

      expect(stopTimer).toHaveBeenCalledWith(
        't',
        '2026-10-23T09:00:00.000Z',
        expect.any(String),
        'e1',
        'sleep',
      );
      expect(queuedWhenAsked).toEqual([
        expect.objectContaining({ type: 'stop', reason: 'sleep' }),
      ]);
    });

    it('sends why with a durable pause too', async () => {
      const ops = new PendingTimerOps(dir, diskBackedStore());
      ops.remember(entry);
      const pauseTimer = vi.fn(() => Promise.resolve(ok));

      await ops.pauseDurably('t', client({ pauseTimer }), undefined, 'shutdown');

      expect(pauseTimer).toHaveBeenCalledWith('t', expect.any(String), 'shutdown');
    });

    it('replays a queued stop with its reason once the server is back', async () => {
      const ops = new PendingTimerOps(dir, diskBackedStore());
      ops.remember(entry);
      await ops.pauseDurably('t', client(), undefined, 'shutdown');
      const stopTimer = vi.fn(() => Promise.resolve(ok));

      await ops.flush('t', client({ stopTimer, pauseTimer: vi.fn(() => Promise.resolve(ok)) }));

      expect(stopTimer.mock.calls.at(-1)?.at(-1)).toBe('shutdown');
    });

    it('sends why with an idle stop', async () => {
      const ops = new PendingTimerOps(dir, diskBackedStore());
      ops.remember(entry);
      const stopTimer = vi.fn(() => Promise.resolve(ok));

      await ops.stopAt('t', client({ stopTimer }), '2026-10-23T09:00:00.000Z', 'idle');

      expect(stopTimer.mock.calls.at(-1)?.at(-1)).toBe('idle');
    });

    it('leaves nothing behind once the server has taken it', async () => {
      const ops = new PendingTimerOps(dir, diskBackedStore());
      ops.remember(entry);

      await ops.pauseDurably('t', client({ pauseTimer: () => Promise.resolve(ok) }));

      // The record had one job and it is done; replaying it would end
      // whatever entry comes next.
      expect(new PendingTimerOps(dir).load()).toEqual([]);
    });

    it('keeps the stop when the server cannot be reached', async () => {
      const ops = new PendingTimerOps(dir, diskBackedStore());
      ops.remember(entry);

      const result = await ops.pauseDurably('t', client());

      expect(result.ok && result.data.endedAt).toBeTruthy();
      expect(new PendingTimerOps(dir).load()).toHaveLength(1);
    });

    it('replays what was already waiting first, rather than closing the wrong entry', async () => {
      const store = diskBackedStore();
      const ops = new PendingTimerOps(dir, store);
      await ops.start('t', 'p2', null, client());
      const pauseTimer = vi.fn();

      await ops.pauseDurably('t', client({ pauseTimer }));

      // A lone pause here would act on whatever the server still thinks
      // is running, which is not the entry this device started offline.
      expect(pauseTimer).not.toHaveBeenCalled();
      expect(ops.load().map((op) => op.type)).toEqual(['start', 'stop']);
    });

    it('asks the server when nothing is known to be running here', async () => {
      // The one case the old unconditional call existed for: an entry the
      // server holds that this device never saw start.
      const pauseTimer = vi.fn(() => Promise.resolve(ok));

      await new PendingTimerOps(dir, diskBackedStore()).pauseDurably(
        't',
        client({ pauseTimer }),
      );

      expect(pauseTimer).toHaveBeenCalled();
    });

    it('survives being killed between writing and sending', async () => {
      const ops = new PendingTimerOps(dir, diskBackedStore());
      ops.remember(entry);

      // The process dies mid-request: no response, nothing cleaned up.
      await ops
        .pauseDurably(
          't',
          client({ pauseTimer: () => Promise.reject(new Error('killed')) }),
        )
        .catch(() => {});

      // A brand new process finds the stop waiting, at the time it really
      // happened — not an entry still running through the night.
      const afterReboot = new PendingTimerOps(dir, diskBackedStore());
      expect(afterReboot.load()).toHaveLength(1);
      expect(afterReboot.load()[0].type).toBe('stop');
    });
  });

  // Main measures staleness from the last real answer, so a queued one
  // must not look like one — or a device unreachable for a fortnight
  // reports itself in touch every time play is pressed.
  describe('an answer the queue made up', () => {
    it('marks an offline start as not having come from the server', async () => {
      const result = await new PendingTimerOps(dir).start(
        't',
        'p2',
        null,
        client(),
      );

      expect(result.ok && result.fromCache).toBe(true);
    });

    it('marks an offline stop the same way', async () => {
      const ops = new PendingTimerOps(dir);
      ops.remember(entry);

      const result = await ops.pause('t', client());

      expect(result.ok && result.fromCache).toBe(true);
    });

    it('leaves a real answer unmarked', async () => {
      const result = await new PendingTimerOps(dir).start(
        't',
        'p2',
        null,
        client({ startTimer: () => Promise.resolve(ok) }),
      );

      expect(result.ok && result.fromCache).toBeUndefined();
    });
  });

  describe('hours the server refuses', () => {
    it('reports them, rather than dropping them where nobody will look', async () => {
      const ops = new PendingTimerOps(dir);
      await ops.start('t', 'p2', null, client());
      const refusal = {
        ...offline,
        status: 400,
        message: 'This start is more than 30 days old.',
      };

      const result = await ops.flush(
        't',
        client({ startTimer: () => Promise.resolve(refusal) }),
      );

      expect(result.settled).toBe(true);
      expect(result.refused).toEqual([
        {
          op: expect.objectContaining({ type: 'start' }) as unknown,
          message: 'This start is more than 30 days old.',
        },
      ]);
    });

    it('says nothing about a sign-out, and keeps the hours for the login that follows', async () => {
      const ops = new PendingTimerOps(dir);
      await ops.start('t', 'p2', null, client());
      const signedOut = { ...offline, status: 401, unauthorized: true };

      const result = await ops.flush(
        't',
        client({ startTimer: () => Promise.resolve(signedOut) }),
      );

      // A revoked session is not a verdict on the work. Dropping the queue
      // here wiped a day's tracking with no message at all.
      expect(result.refused).toEqual([]);
      expect(result.signedOut).toBe(true);
      expect(result.settled).toBe(false);
      expect(ops.load()).toHaveLength(1);
    });

    it('reports nothing when everything lands', async () => {
      const ops = new PendingTimerOps(dir);
      await ops.start('t', 'p2', null, client());

      const result = await ops.flush(
        't',
        client({ startTimer: () => Promise.resolve(ok) }),
      );

      expect(result.refused).toEqual([]);
    });
  });

  // The bug this file's `serverVerdict` split exists for: a replay used to
  // leave the queue on *any* HTTP status, so reconnecting into a deploy,
  // an overloaded minute or a revoked session deleted real hours.
  describe('hours the server has not decided about', () => {
    const unavailable = { ...offline, status: 503, message: 'Service Unavailable' };

    it('keeps a start the server was too busy to answer, and replays it after', async () => {
      const ops = new PendingTimerOps(dir);
      await ops.start('t', 'p2', null, client());
      const queued = ops.load();

      const first = await ops.flush('t', client({ startTimer: () => Promise.resolve(unavailable) }));

      expect(first.settled).toBe(false);
      expect(first.refused).toEqual([]);
      expect(ops.load()).toEqual(queued);

      // Past the wait, with the deploy finished.
      ops.retryNow();
      const startTimer = vi.fn(() => Promise.resolve(ok));
      expect((await ops.flush('t', client({ startTimer }))).settled).toBe(true);
      expect(startTimer).toHaveBeenCalledWith('t', 'p2', null, (queued[0] as { at: string }).at, expect.any(String), undefined);
    });

    // Keeping idle time while offline is the easy way to lose the amount:
    // the start goes in the queue, and the kept stretch has to go with it.
    it('replays a kept idle stretch with the start it belongs to', async () => {
      const ops = new PendingTimerOps(dir);
      await ops.start(
        't',
        'p2',
        null,
        client({ startTimer: () => Promise.resolve(unavailable) }),
        '2026-10-09T09:00:00.000Z',
        1200,
      );

      const startTimer = vi.fn(() => Promise.resolve(ok));
      ops.retryNow();
      await ops.flush('t', client({ startTimer }));

      expect(startTimer).toHaveBeenCalledWith(
        't',
        'p2',
        null,
        '2026-10-09T09:00:00.000Z',
        expect.any(String),
        1200,
      );
    });

    // The backend validates with forbidNonWhitelisted, so one that predates
    // `idleSeconds` answers 400 — a rejection the queue would otherwise read
    // as final, dropping the start and the hours with it. Keep the hours,
    // lose only the annotation.
    it('retries a start without the kept stretch when the server rejects it', async () => {
      const ops = new PendingTimerOps(dir);
      const rejected = {
        ok: false as const,
        message: 'property idleSeconds should not exist',
        status: 400,
      };
      const startTimer = vi
        .fn()
        .mockResolvedValueOnce(rejected)
        .mockResolvedValueOnce(ok);

      const result = await ops.start(
        't',
        'p2',
        null,
        client({ startTimer }),
        '2026-10-09T09:00:00.000Z',
        1200,
      );

      expect(result.ok).toBe(true);
      expect(startTimer).toHaveBeenCalledTimes(2);
      // Same opId both times, so the server cannot count it twice.
      const [first, second] = startTimer.mock.calls as unknown[][];
      expect(first[5]).toBe(1200);
      expect(second[5]).toBeUndefined();
      expect(second[4]).toBe(first[4]);
      // Nothing left queued: the hours landed.
      expect(ops.load()).toEqual([]);
    });

    // As the kept stretch above: a backend predating `entryId` answers 400,
    // which the queue would read as final.
    it('retries a replayed stop without the entry it names when the server rejects it', async () => {
      const ops = new PendingTimerOps(dir);
      ops.remember(entry);
      await ops.pause('t', client());
      const rejected = {
        ok: false as const,
        message: 'property entryId should not exist',
        status: 400,
      };
      const stopTimer = vi
        .fn()
        .mockResolvedValueOnce(rejected)
        .mockResolvedValueOnce(ok);

      const result = await ops.flush('t', client({ stopTimer }));

      expect(result.settled).toBe(true);
      expect(result.refused).toEqual([]);
      const [first, second] = stopTimer.mock.calls as unknown[][];
      expect(first[3]).toBe('e1');
      expect(second[3]).toBeUndefined();
      // Same opId both times, so the server cannot count it twice.
      expect(second[2]).toBe(first[2]);
    });

    // There is no row to name: the server has never heard of this entry.
    it('names no server entry for a stop ending one this agent invented offline, only its local one', async () => {
      const ops = new PendingTimerOps(dir);
      await ops.start('t', 'p2', null, client());
      await ops.pause('t', client());

      const [start, stop] = ops.load() as { localEntryId?: string }[];
      expect(stop).toEqual({
        type: 'stop',
        at: expect.any(String) as string,
        opId: expect.any(String) as string,
        localEntryId: start.localEntryId,
      });
    });

    it('splits the running entry on the same project and task', async () => {
      const ops = new PendingTimerOps(dir);
      ops.remember({ ...entry, projectId: 'p7', taskId: 't7' });
      const switchTimer = vi.fn(() => Promise.resolve(ok));

      const result = await ops.splitRunning('t', client({ switchTimer }));

      expect(result?.ok).toBe(true);
      expect(switchTimer).toHaveBeenCalledWith(
        't',
        'p7',
        't7',
        expect.any(String),
        expect.any(String),
      );
    });

    it('splits nothing when no timer is running here', async () => {
      const ops = new PendingTimerOps(dir);
      const switchTimer = vi.fn(() => Promise.resolve(ok));

      expect(await ops.splitRunning('t', client({ switchTimer }))).toBeNull();
      expect(switchTimer).not.toHaveBeenCalled();
    });

    // A paused entry is already closed; resuming opens a fresh one, so
    // there is no boundary to draw and splitting would start a second
    // timer behind somebody's back.
    it('leaves a paused entry alone', async () => {
      const ops = new PendingTimerOps(dir);
      ops.remember({ ...entry, pausedAt: '2026-10-09T09:00:00.000Z' });
      const switchTimer = vi.fn(() => Promise.resolve(ok));

      expect(await ops.splitRunning('t', client({ switchTimer }))).toBeNull();
      expect(switchTimer).not.toHaveBeenCalled();
    });

    it('does not retry a start that carried no kept stretch', async () => {
      const ops = new PendingTimerOps(dir);
      const startTimer = vi.fn(() =>
        Promise.resolve({
          ok: false as const,
          message: 'Too old to record',
          status: 400,
        }),
      );

      await ops.start('t', 'p2', null, client({ startTimer }));

      expect(startTimer).toHaveBeenCalledTimes(1);
    });

    it('keeps the stop paired to a start the server could not answer', async () => {
      const ops = new PendingTimerOps(dir);
      await ops.start('t', 'p2', null, client());
      await ops.pause('t', client());

      await ops.flush('t', client({ startTimer: () => Promise.resolve(unavailable) }));

      // Dropping the start used to take its stop with it — correct for a
      // refusal, catastrophic for a blip.
      expect(ops.load().map((op) => op.type)).toEqual(['start', 'stop']);
    });

    it('keeps a stop whose start already landed, rather than leaving the entry open for ever', async () => {
      const ops = new PendingTimerOps(dir);
      await ops.start('t', 'p2', null, client());
      await ops.pause('t', client());

      const result = await ops.flush(
        't',
        client({
          startTimer: () => Promise.resolve(ok),
          stopTimer: () => Promise.resolve(unavailable),
        }),
      );

      expect(result.settled).toBe(false);
      expect(ops.load().map((op) => op.type)).toEqual(['stop']);
    });

    it('keeps an op a proxy answered with something nobody recognises', async () => {
      const ops = new PendingTimerOps(dir);
      await ops.start('t', 'p2', null, client());

      await ops.flush('t', client({ startTimer: () => Promise.resolve({ ...offline, status: 451 }) }));

      expect(ops.load()).toHaveLength(1);
    });

    it('still drops and reports a work-time limit, which is a real answer', async () => {
      const ops = new PendingTimerOps(dir);
      await ops.start('t', 'p2', null, client());
      const limit = {
        ...offline,
        status: 403,
        message: 'You have reached your daily limit of 8 hours.',
      };

      const result = await ops.flush('t', client({ startTimer: () => Promise.resolve(limit) }));

      // 403 is not in the ticket's suggested drop list; leaving it out
      // would have this retry for ever and the queue never drain.
      expect(result.settled).toBe(true);
      expect(result.refused).toEqual([
        { op: expect.objectContaining({ type: 'start' }) as unknown, message: limit.message },
      ]);
      expect(ops.load()).toEqual([]);
    });
  });

  describe('leaving a struggling server alone', () => {
    const unavailable = { ...offline, status: 503, message: 'Service Unavailable' };
    let clock: number;
    const options = () => ({ now: () => clock, random: () => 0 });

    beforeEach(() => {
      clock = 1_000_000;
    });

    it('does not ask again until the backoff has elapsed', async () => {
      const ops = new PendingTimerOps(dir, undefined, options());
      await ops.start('t', 'p2', null, client());
      await ops.flush('t', client({ startTimer: () => Promise.resolve(unavailable) }));

      const startTimer = vi.fn(() => Promise.resolve(ok));
      clock += 15_000; // the next replay tick
      expect((await ops.flush('t', client({ startTimer }))).settled).toBe(false);
      expect(startTimer).not.toHaveBeenCalled();

      clock += 30_000;
      expect((await ops.flush('t', client({ startTimer }))).settled).toBe(true);
      expect(startTimer).toHaveBeenCalledTimes(1);
    });

    it('backs off further each time it is told to wait', async () => {
      const ops = new PendingTimerOps(dir, undefined, { now: () => clock, random: () => 1 });
      await ops.start('t', 'p2', null, client());
      const busy = client({ startTimer: () => Promise.resolve(unavailable) });

      await ops.flush('t', busy); // 30s
      clock += 30_000;
      await ops.flush('t', busy); // doubles to 60s at full jitter
      clock += 30_000;

      const startTimer = vi.fn(() => Promise.resolve(ok));
      await ops.flush('t', client({ startTimer }));
      // A flat delay would have been due by now; the doubled one is not.
      expect(startTimer).not.toHaveBeenCalled();
    });

    it('forgets the wait as soon as something lands', async () => {
      // Full jitter, so a second consecutive failure would wait 60s and a
      // reset one waits 30s — the difference this is checking.
      const ops = new PendingTimerOps(dir, undefined, { now: () => clock, random: () => 1 });
      await ops.start('t', 'p2', null, client());
      await ops.pause('t', client());
      await ops.flush('t', client({ startTimer: () => Promise.resolve(unavailable) }));
      clock += 30_000;

      // The start lands, the stop is refused again: the wait restarts from
      // the bottom rather than carrying the first failure's exponent.
      await ops.flush(
        't',
        client({
          startTimer: () => Promise.resolve(ok),
          stopTimer: () => Promise.resolve(unavailable),
        }),
      );

      const stopTimer = vi.fn(() => Promise.resolve(ok));
      clock += 30_000;
      expect((await ops.flush('t', client({ stopTimer }))).settled).toBe(true);
    });

    it('waits for no server that never answered — that is an outage, not a refusal', async () => {
      const ops = new PendingTimerOps(dir, undefined, options());
      await ops.start('t', 'p2', null, client());
      await ops.flush('t', client());

      // Quick retries are the only thing that notices a reconnection.
      const startTimer = vi.fn(() => Promise.resolve(ok));
      expect((await ops.flush('t', client({ startTimer }))).settled).toBe(true);
    });

    it('tries once more when somebody presses Quit', async () => {
      const ops = new PendingTimerOps(dir, undefined, options());
      await ops.start('t', 'p2', null, client());
      await ops.flush('t', client({ startTimer: () => Promise.resolve(unavailable) }));

      expect(ops.isDue()).toBe(false);
      ops.retryNow();
      const startTimer = vi.fn(() => Promise.resolve(ok));
      await ops.flush('t', client({ startTimer }));
      expect(startTimer).toHaveBeenCalled();
    });
  });


  // The same rule, applied to the click itself rather than its replay:
  // a 503 on Play used to surface as an error and lose the start outright.
  describe('a click the server could not answer', () => {
    it('queues a start the server was too busy for', async () => {
      const ops = new PendingTimerOps(dir, diskBackedStore());

      const result = await ops.start(
        't',
        'p2',
        null,
        client({ startTimer: () => Promise.resolve({ ...offline, status: 503 }) }),
      );

      expect(result.ok && result.fromCache).toBe(true);
      expect(ops.load()).toHaveLength(1);
    });

    it('still surfaces a refusal the person has to see', async () => {
      const ops = new PendingTimerOps(dir, diskBackedStore());

      const result = await ops.start(
        't',
        'p2',
        null,
        client({
          startTimer: () =>
            Promise.resolve({ ...offline, status: 409, message: 'A timer is already running on this device.' }),
        }),
      );

      expect(result.ok).toBe(false);
      expect(ops.load()).toEqual([]);
    });

    it('refuses to start a clock for a session that is already gone', async () => {
      const ops = new PendingTimerOps(dir, diskBackedStore());
      await ops.start('t', 'p2', null, client());

      const signedOut = { ...offline, status: 401, unauthorized: true };
      const result = await ops.start('t', 'p3', null, client({ startTimer: () => Promise.resolve(signedOut) }));

      // Queueing it would tick in front of somebody whose hours can never
      // land; `unauthorized` is what makes main sign out instead.
      expect(result.ok).toBe(false);
      expect(!result.ok && result.unauthorized).toBe(true);
      expect(ops.load()).toHaveLength(1);
    });
  });

  // A request that times out after the server applied it used to come back
  // as "time could not be saved", because the queued copy was given a new
  // name and the server could not recognise it as the same operation.
  describe('an answer that never arrived', () => {
    /** What a 5s `REQUEST_TIMEOUT_MS` abort looks like: no status at all. */
    const timedOut = () => Promise.resolve(offline);

    it('queues a start under the id the first attempt already sent', async () => {
      const ops = new PendingTimerOps(dir, diskBackedStore());
      const startTimer = vi.fn(timedOut);

      await ops.start('t', 'p2', null, client({ startTimer }));

      const sent = (startTimer.mock.calls[0] as unknown[])[4] as string;
      expect(sent).toEqual(expect.any(String));
      expect((ops.load()[0] as { opId: string }).opId).toBe(sent);
    });

    it('queues a pause under the id the first attempt already sent', async () => {
      const ops = new PendingTimerOps(dir, diskBackedStore());
      ops.remember(entry);
      const pauseTimer = vi.fn(timedOut);

      await ops.pause('t', client({ pauseTimer }));

      const sent = (pauseTimer.mock.calls[0] as unknown[])[1] as string;
      expect(sent).toEqual(expect.any(String));
      expect((ops.load()[0] as { opId: string }).opId).toBe(sent);
    });

    it('names the entry a backdated stop ends, so a server that already closed it still finds it', async () => {
      const ops = new PendingTimerOps(dir, diskBackedStore());
      ops.remember(entry);
      const stopTimer = vi.fn(() => Promise.resolve(ok));

      await ops.stopAt('t', client({ stopTimer }), '2026-10-09T09:30:00.000Z');

      expect(stopTimer).toHaveBeenCalledWith('t', '2026-10-09T09:30:00.000Z', expect.any(String), 'e1');
    });

    it('sends no time with a stop that was not backdated, which the server would read as a discard', async () => {
      const ops = new PendingTimerOps(dir, diskBackedStore());
      ops.remember(entry);
      const stopTimer = vi.fn(() => Promise.resolve(ok));

      await ops.stopAt('t', client({ stopTimer }));

      expect(stopTimer).toHaveBeenCalledWith('t', undefined, expect.any(String), 'e1');
    });

    it('names no entry for one invented offline, which the server has never seen', async () => {
      const ops = new PendingTimerOps(dir, diskBackedStore());
      ops.remember({ ...entry, id: 'offline-1' });
      const stopTimer = vi.fn(() => Promise.resolve(ok));

      await ops.pauseDurably('t', client({ stopTimer }), '2026-10-09T09:30:00.000Z');

      expect(stopTimer).toHaveBeenCalledWith('t', '2026-10-09T09:30:00.000Z', expect.any(String), undefined);
    });

    it('asks again without the entry when an older backend refuses the field', async () => {
      const ops = new PendingTimerOps(dir, diskBackedStore());
      ops.remember(entry);
      const stopTimer = vi
        .fn()
        .mockResolvedValueOnce({ ...offline, status: 400 })
        .mockResolvedValueOnce(ok);

      const result = await ops.pauseDurably('t', client({ stopTimer }), '2026-10-09T09:30:00.000Z');

      expect(stopTimer).toHaveBeenLastCalledWith('t', '2026-10-09T09:30:00.000Z', expect.any(String), undefined);
      expect(result.ok && !result.fromCache).toBe(true);
      expect(ops.load()).toEqual([]);
    });

    it('queues an idle stop under the id the first attempt already sent', async () => {
      const ops = new PendingTimerOps(dir, diskBackedStore());
      ops.remember(entry);
      const stopTimer = vi.fn(timedOut);

      await ops.stopAt('t', client({ stopTimer }), '2026-10-09T09:30:00.000Z');

      const sent = (stopTimer.mock.calls[0] as unknown[])[2] as string;
      expect(sent).toEqual(expect.any(String));
      expect((ops.load()[0] as { opId: string }).opId).toBe(sent);
    });

    it('names the write-ahead pause, which is the one that cannot be retried', async () => {
      // `pauseDurably` runs while the OS is already shutting the machine
      // down — the likeliest moment of all for a reply not to arrive.
      const ops = new PendingTimerOps(dir, diskBackedStore());
      ops.remember(entry);
      const pauseTimer = vi.fn(timedOut);

      await ops.pauseDurably('t', client({ pauseTimer }));

      expect((pauseTimer.mock.calls[0] as unknown[])[1]).toBe(
        (ops.load()[0] as { opId: string }).opId,
      );
    });

    it('sends the switch under the ids its queued halves will carry', async () => {
      const ops = new PendingTimerOps(dir, diskBackedStore());
      ops.remember(entry);
      const switchTimer = vi.fn(timedOut);

      await ops.switchTo('t', 'p2', null, client({ switchTimer }));

      // A switch writes two rows, so recognising a replay of it takes two
      // ids — and they have to be the ones the first attempt sent, or the
      // queued stop meets the entry the switch just started and is refused.
      const [, , , sentStop, sentStart] = switchTimer.mock.calls[0] as unknown[];
      const [stop, start] = ops.load() as { opId: string }[];
      expect(sentStop).toBe(stop.opId);
      expect(sentStart).toBe(start.opId);
    });

    it('replays the whole switch under the ids its own halves were queued with', async () => {
      const ops = new PendingTimerOps(dir, diskBackedStore());
      ops.remember(entry);
      await ops.switchTo('t', 'p2', null, client());
      const [stop, start] = ops.load() as { opId: string }[];

      const stopTimer = vi.fn(() => Promise.resolve({ ...ok, data: { ...entry, endedAt: '2026-10-09T09:00:00.000Z' } }));
      const startTimer = vi.fn(() => Promise.resolve(ok));
      await ops.flush('t', client({ stopTimer, startTimer }));

      expect((stopTimer.mock.calls[0] as unknown[])[2]).toBe(stop.opId);
      expect((startTimer.mock.calls[0] as unknown[])[4]).toBe(start.opId);
    });
  });

  // Waking offline: the sync loop's flush is mid-send when the wake restart
  // queues its start. Writing the flush's own copy back erased that start,
  // the timer cleared, and everything after the sleep went untracked.
  describe('flushes that overlap', () => {
    function deferred<T>() {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    }

    it('keeps a start queued while another flush is still sending', async () => {
      const ops = new PendingTimerOps(dir, diskBackedStore());
      ops.remember(entry);
      await ops.pause('t', client());
      const slowStop = deferred<typeof offline>();

      const flushing = ops.flush('t', client({ stopTimer: () => slowStop.promise }));
      // The stop fails only after the click has had time to queue its start,
      // as a request to an unreachable server does.
      setTimeout(() => slowStop.resolve(offline), 20);
      await ops.start('t', 'p1', null, client());
      await flushing;

      expect(ops.load().map((op) => op.type)).toEqual(['stop', 'start']);
    });

    it('sends each action once, in order, however many flushes are asked for', async () => {
      const ops = new PendingTimerOps(dir, diskBackedStore());
      ops.remember(entry);
      await ops.pause('t', client());
      await ops.start('t', 'p2', null, client());
      const slowStop = deferred<typeof ok>();
      const calls: string[] = [];
      const server = client({
        stopTimer: vi.fn(() => {
          calls.push('stop');
          return slowStop.promise;
        }),
        startTimer: vi.fn(() => {
          calls.push('start');
          return Promise.resolve(ok);
        }),
      });

      const first = ops.flush('t', server);
      const second = ops.flush('t', server);
      slowStop.resolve({ ...ok, data: { ...entry, endedAt: '2026-10-09T09:00:00.000Z' } });
      const results = await Promise.all([first, second]);

      expect(calls).toEqual(['stop', 'start']);
      expect(results.every((result) => result.settled)).toBe(true);
      expect(ops.load()).toEqual([]);
    });

    it('reports a refusal met on the way to a click, exactly once', async () => {
      const ops = new PendingTimerOps(dir, diskBackedStore());
      await ops.start('t', 'p2', null, client());
      const onRefused = vi.fn();
      ops.onRefused(onRefused);
      const refusal = { ...offline, status: 409, message: 'Work-time limit reached.' };
      const startTimer = vi
        .fn()
        .mockResolvedValueOnce(refusal)
        .mockResolvedValue(ok);

      await ops.start('t', 'p3', null, client({ startTimer }));

      expect(onRefused).toHaveBeenCalledTimes(1);
      expect(onRefused).toHaveBeenCalledWith([
        {
          op: expect.objectContaining({ type: 'start', projectId: 'p2' }) as unknown,
          message: 'Work-time limit reached.',
        },
      ]);
    });
  });

  // A stop queued while the running entry existed only on this machine has
  // no server id to name. Sent bare, the server ends whatever this device has
  // running — or, with nothing running, refuses it: "No timer is currently
  // running on this device", the popup after a sleep.
  describe('the timer log', () => {
    it('records what was queued, each attempt and its verdict, and a refusal with its reason', async () => {
      const events: { event: string; fields: Record<string, unknown> }[] = [];
      const ops = new PendingTimerOps(dir, diskBackedStore());
      ops.setLog((event, fields) => events.push({ event, fields }));
      ops.remember(entry);

      await ops.pause('t', client());
      const queued = events.find((e) => e.event === 'queued');
      expect(queued?.fields).toMatchObject({ type: 'stop', entryId: 'e1' });
      const opId = queued?.fields.opId;

      const refused = { ok: false as const, status: 404, message: 'No timer is currently running on this device.' };
      await ops.flush('t', client({ stopTimer: () => Promise.resolve(refused) }));

      expect(events.at(-1)).toEqual({
        event: 'sent',
        fields: {
          type: 'stop',
          opAt: expect.any(String) as string,
          opId,
          entryId: 'e1',
          localEntryId: undefined,
          verdict: 'rejected',
          status: 404,
          message: 'No timer is currently running on this device.',
        },
      });
    });

    it('records an offline entry getting its server id, and a stop dropped for want of one', async () => {
      const events: { event: string; fields: Record<string, unknown> }[] = [];
      const ops = new PendingTimerOps(dir, diskBackedStore());
      ops.setLog((event, fields) => events.push({ event, fields }));
      await ops.start('t', 'p1', null, client());
      await ops.pause('t', client());

      await ops.flush('t', client({
        startTimer: () => Promise.resolve({ ok: true as const, data: { ...entry, id: 's1' } }),
        stopTimer: () => Promise.resolve(ok),
      }));

      // The pause tries the queued start first, offline, so it is sent twice.
      expect(events.map((e) => e.event)).toEqual(['queued', 'sent', 'queued', 'sent', 'named', 'sent']);
      expect(events[1].fields).toMatchObject({ type: 'start', verdict: 'undecided' });
      expect(events[4].fields).toMatchObject({ entryId: 's1' });

      writeFileSync(
        join(dir, 'pending-timer-ops.json'),
        JSON.stringify([{ type: 'stop', at: entry.startedAt, opId: 'orphan', localEntryId: 'offline-x' }]),
      );
      await ops.flush('t', client());
      expect(events.at(-1)).toEqual({
        event: 'dropped',
        fields: { opId: 'orphan', localEntryId: 'offline-x', reason: 'its start never reached the server' },
      });
    });
  });

  describe('stops for an entry started offline', () => {
    const serverEntry = (id: string) => ({ ...ok, data: { ...entry, id } });
    const ended = { ...ok, data: { ...entry, endedAt: '2026-10-09T09:00:00.000Z' } };

    it('name the entry the server created for their start', async () => {
      const ops = new PendingTimerOps(dir, diskBackedStore());
      await ops.start('t', 'p2', null, client());
      await ops.pause('t', client());
      const stopTimer = vi.fn(() => Promise.resolve(ended));

      await ops.flush(
        't',
        client({ startTimer: () => Promise.resolve(serverEntry('s1')), stopTimer }),
      );

      expect((stopTimer.mock.calls[0] as unknown[])[3]).toBe('s1');
      expect(ops.load()).toEqual([]);
    });

    it('each name their own entry across several offline starts', async () => {
      const ops = new PendingTimerOps(dir, diskBackedStore());
      await ops.start('t', 'p2', null, client());
      await ops.pause('t', client());
      await ops.start('t', 'p3', null, client());
      await ops.pause('t', client());
      const stopTimer = vi.fn(() => Promise.resolve(ended));
      const startTimer = vi
        .fn()
        .mockResolvedValueOnce(serverEntry('s1'))
        .mockResolvedValueOnce(serverEntry('s2'));

      await ops.flush('t', client({ startTimer, stopTimer }));

      expect(stopTimer.mock.calls.map((call) => (call as unknown[])[3])).toEqual(['s1', 's2']);
    });

    it('go with their start when the server refuses it, and leave the next ones alone', async () => {
      const ops = new PendingTimerOps(dir, diskBackedStore());
      await ops.start('t', 'p2', null, client());
      await ops.pause('t', client());
      await ops.start('t', 'p3', null, client());
      await ops.pause('t', client());
      const refusal = { ...offline, status: 409, message: 'Work-time limit reached.' };
      const stopTimer = vi.fn(() => Promise.resolve(ended));
      const startTimer = vi
        .fn()
        .mockResolvedValueOnce(refusal)
        .mockResolvedValueOnce(serverEntry('s2'));

      const result = await ops.flush('t', client({ startTimer, stopTimer }));

      expect(stopTimer).toHaveBeenCalledTimes(1);
      expect((stopTimer.mock.calls[0] as unknown[])[3]).toBe('s2');
      expect(result.settled).toBe(true);
    });

    it('are not sent once their start is gone', async () => {
      const ops = new PendingTimerOps(dir, diskBackedStore());
      await ops.start('t', 'p2', null, client());
      await ops.pause('t', client());
      // The start is lost — by the overlap fixed above, or by a version
      // that had that bug still queueing.
      const file = join(dir, 'pending-timer-ops.json');
      const queued = JSON.parse(readFileSync(file, 'utf-8')) as { type: string }[];
      writeFileSync(file, JSON.stringify(queued.filter((op) => op.type !== 'start')));
      const stopTimer = vi.fn(() => Promise.resolve(ended));

      const result = await ops.flush('t', client({ stopTimer }));

      expect(stopTimer).not.toHaveBeenCalled();
      expect(result.settled).toBe(true);
    });
  });
});

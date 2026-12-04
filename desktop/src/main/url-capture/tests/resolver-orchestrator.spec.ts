import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DebugRecord } from '../debug-harness';
import { ResolverOrchestrator } from '../resolver-orchestrator';
import type { EngineEvent } from '../session-types';

const mockResolverPath = join(__dirname, 'mock-resolver.mjs');
const fixturesDir = join(__dirname, 'fixtures');

let orchestrator: ResolverOrchestrator | null = null;

afterEach(() => {
  orchestrator?.stop();
  orchestrator = null;
});

function waitFor<T>(check: () => T | undefined, timeoutMs = 2000): Promise<T> {
  return new Promise((resolvePromise, rejectPromise) => {
    const start = Date.now();
    const poll = (): void => {
      const value = check();
      if (value !== undefined) {
        resolvePromise(value);
        return;
      }
      if (Date.now() - start > timeoutMs) {
        rejectPromise(new Error('waitFor timed out'));
        return;
      }
      setTimeout(poll, 10);
    };
    poll();
  });
}

describe('ResolverOrchestrator', () => {
  it('turns a focus event into focusChanged, then a valid resolve into urlResolved', async () => {
    const events: EngineEvent[] = [];
    orchestrator = new ResolverOrchestrator({
      spawnConfig: {
        command: process.execPath,
        args: [mockResolverPath, join(fixturesDir, 'orchestrator-happy-path.json')],
      },
      reportEvent: (event) => events.push(event),
      heartbeatIntervalMs: 10_000, // only the immediate post-focus resolve matters for this test
      logger: () => undefined,
    });
    orchestrator.setTimerRunning(true);
    orchestrator.start();

    const focusChanged = await waitFor(() => events.find((e) => e.type === 'focusChanged'));
    expect(focusChanged.type === 'focusChanged' && focusChanged.target).toEqual({
      browser: 'chrome.exe',
      pid: 111,
      hwnd: 222,
    });

    const urlResolved = await waitFor(() => events.find((e) => e.type === 'urlResolved'));
    if (urlResolved.type !== 'urlResolved') throw new Error('unreachable');
    expect(urlResolved.url).toBe('https://example.com/a');
    expect(urlResolved.host).toBe('example.com');
    expect(urlResolved.pid).toBe(111);
    expect(urlResolved.hwnd).toBe(222);
    expect(urlResolved.browser).toBe('chrome.exe');
  });

  it('keeps an unreadable browser window as urlUnreadable, but never a non-browser one', async () => {
    const events: EngineEvent[] = [];
    orchestrator = new ResolverOrchestrator({
      spawnConfig: {
        command: process.execPath,
        args: [mockResolverPath, join(fixturesDir, 'orchestrator-unreadable.json')],
      },
      reportEvent: (event) => events.push(event),
      heartbeatIntervalMs: 10_000,
      logger: () => undefined,
      identifyBrowser: (app) => (app === 'Google Chrome' ? 'chrome' : null),
      platformSource: 'atspi',
    });
    orchestrator.setTimerRunning(true);
    orchestrator.start();

    const unreadable = await waitFor(() => events.find((e) => e.type === 'urlUnreadable'));
    expect(unreadable).toMatchObject({ pid: 111, hwnd: 222, browser: 'chrome', source: 'atspi' });

    // The terminal's identical failure is only a focus change, never unknown time.
    await waitFor(() =>
      events.find((e) => e.type === 'focusChanged' && e.target?.pid === 333),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(events.filter((e) => e.type === 'urlUnreadable')).toHaveLength(1);
  });

  it('drops an unreadable window as before when no browser identifier is given', async () => {
    const events: EngineEvent[] = [];
    orchestrator = new ResolverOrchestrator({
      spawnConfig: {
        command: process.execPath,
        args: [mockResolverPath, join(fixturesDir, 'orchestrator-unreadable.json')],
      },
      reportEvent: (event) => events.push(event),
      heartbeatIntervalMs: 10_000,
      logger: () => undefined,
    });
    orchestrator.setTimerRunning(true);
    orchestrator.start();

    await waitFor(() => events.find((e) => e.type === 'focusChanged' && e.target?.pid === 333));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(events.some((e) => e.type === 'urlUnreadable')).toBe(false);
  });

  it('drops a reading that fails normalization — no urlResolved event at all', async () => {
    const events: EngineEvent[] = [];
    orchestrator = new ResolverOrchestrator({
      spawnConfig: {
        command: process.execPath,
        args: [mockResolverPath, join(fixturesDir, 'orchestrator-happy-path.json')],
      },
      reportEvent: (event) => events.push(event),
      heartbeatIntervalMs: 30, // fast enough to reach the fixture's 2nd (garbage) resolve rule
      logger: () => undefined,
    });
    orchestrator.setTimerRunning(true);
    orchestrator.start();

    // Wait for the first (valid) urlResolved, then the heartbeat's next
    // tick consumes the fixture's 2nd rule — a raw search-query string —
    // which normalizeAddressBarReading must reject.
    await waitFor(() => events.find((e) => e.type === 'urlResolved'));
    await new Promise((r) => setTimeout(r, 100));

    const urlResolvedEvents = events.filter((e) => e.type === 'urlResolved');
    expect(urlResolvedEvents).toHaveLength(1); // only the valid one — the garbage reading never became an event
  });

  it('records every reading to the debug sink, accepted and rejected alike, when one is provided', async () => {
    const events: EngineEvent[] = [];
    const debugRecords: DebugRecord[] = [];
    orchestrator = new ResolverOrchestrator({
      spawnConfig: {
        command: process.execPath,
        args: [mockResolverPath, join(fixturesDir, 'orchestrator-happy-path.json')],
      },
      reportEvent: (event) => events.push(event),
      heartbeatIntervalMs: 30,
      logger: () => undefined,
      debugSink: { record: (entry) => debugRecords.push(entry) },
    });
    orchestrator.setTimerRunning(true);
    orchestrator.start();

    await waitFor(() => events.find((e) => e.type === 'urlResolved'));
    await waitFor(() => (debugRecords.length >= 2 ? debugRecords : undefined));

    const accepted = debugRecords.find((r) => r.decision === 'accepted');
    const rejected = debugRecords.find((r) => r.decision?.startsWith('rejected:'));
    expect(accepted).toBeDefined();
    expect(accepted?.normalized).toBe('https://example.com/a');
    expect(rejected).toBeDefined();
    expect(rejected?.normalized).toBeUndefined();
    expect(rejected?.raw).toBe('how do I center a div');
  });

  describe('off the clock', () => {
    function happyPath(overrides: Partial<ConstructorParameters<typeof ResolverOrchestrator>[0]> = {}) {
      const events: EngineEvent[] = [];
      const debugRecords: DebugRecord[] = [];
      orchestrator = new ResolverOrchestrator({
        spawnConfig: {
          command: process.execPath,
          args: [mockResolverPath, join(fixturesDir, 'orchestrator-happy-path.json')],
        },
        reportEvent: (event) => events.push(event),
        heartbeatIntervalMs: 30,
        logger: () => undefined,
        debugSink: { record: (entry) => debugRecords.push(entry) },
        ...overrides,
      });
      return { subject: orchestrator, events, debugRecords };
    }

    it('reads no address bar while the timer is stopped, but keeps hearing about focus', async () => {
      const { subject, events, debugRecords } = happyPath();
      subject.start();

      await waitFor(() => events.find((e) => e.type === 'focusChanged'));
      await new Promise((r) => setTimeout(r, 120)); // several heartbeat intervals

      expect(debugRecords).toEqual([]); // not a single resolve was sent
      expect(events.some((e) => e.type === 'urlResolved')).toBe(false);
    });

    it('reads the window already in front as soon as the timer starts', async () => {
      const { subject, events } = happyPath();
      subject.start();
      await waitFor(() => events.find((e) => e.type === 'focusChanged'));

      subject.setTimerRunning(true);

      const urlResolved = await waitFor(() => events.find((e) => e.type === 'urlResolved'));
      expect(urlResolved).toMatchObject({ pid: 111, url: 'https://example.com/a' });
    });

    it('stops reading once the timer stops', async () => {
      const { subject, events, debugRecords } = happyPath();
      subject.setTimerRunning(true);
      subject.start();
      await waitFor(() => events.find((e) => e.type === 'urlResolved'));

      subject.setTimerRunning(false);
      await new Promise((r) => setTimeout(r, 40)); // let a read already out settle
      const readsAtStop = debugRecords.length;
      await new Promise((r) => setTimeout(r, 120));

      expect(debugRecords).toHaveLength(readsAtStop);
    });

    it('runs a polling side-car only while the timer runs, when asked to', async () => {
      const { subject, events } = happyPath({ runOnlyWhileTimerRuns: true });
      subject.start();
      await new Promise((r) => setTimeout(r, 120));

      expect(events).toEqual([]); // never spawned: no focus, no reads
      expect(subject.healthSnapshot().lastReadyAt).toBeNull();

      subject.setTimerRunning(true);
      await waitFor(() => events.find((e) => e.type === 'urlResolved'));

      subject.setTimerRunning(false);
      const eventsAtStop = events.length;
      await new Promise((r) => setTimeout(r, 120));
      expect(events).toHaveLength(eventsAtStop);
    });

    it('survives a day of pauses and resumes, including one straight after another', async () => {
      const { subject, events } = happyPath({ runOnlyWhileTimerRuns: true });
      subject.start();
      const resolvedCount = (): number => events.filter((e) => e.type === 'urlResolved').length;

      for (let cycle = 1; cycle <= 3; cycle += 1) {
        subject.setTimerRunning(true);
        await waitFor(() => (resolvedCount() >= cycle ? true : undefined));
        subject.setTimerRunning(false);
        if (cycle === 2) {
          // Paused and resumed at once: the old side-car is still exiting.
          subject.setTimerRunning(true);
          subject.setTimerRunning(false);
        }
      }

      expect(subject.healthSnapshot().state).not.toBe('degraded');
      expect(subject.healthSnapshot().recentErrorCounts).toEqual({});
    });
  });
});

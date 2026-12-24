import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * Runs the real renderer in jsdom against a stubbed `window.api`, to pin how
 * tracking setup behaves when its first requests fail.
 *
 * The case this exists for: the app autostarts at OS login, often before the
 * network is up, so the first `listProjects` answers "Could not reach the
 * server". That load used to run exactly once — the list stayed empty, the
 * real error was replaced by "No projects are available to track time
 * against.", and only logging out and back in (which reruns setup) fixed it.
 *
 * Lives under main/tests rather than beside the renderer because vitest only
 * collects `src/main`.
 */
const RENDERER_DIR = join(__dirname, '..', '..', 'renderer');

/** Shrunk so a retry on the poll cadence lands within a short real-time wait. */
const FAST_POLL_MS = 50;

function rendererScript(pollMs: number, idlePollMs: number): string {
  // The renderer is a module in the app but is eval'd as a plain script
  // here, so its local imports are inlined rather than resolved.
  const imported = ['reminder-message.ts', 'refused-time-notice.ts', 'idle-hold.ts', 'app-stop.ts', 'stop-reason.ts']
    .map((file) => readFileSync(join(RENDERER_DIR, file), 'utf8').replace(/^export /gm, ''))
    .join('\n');
  const source =
    imported +
    readFileSync(join(RENDERER_DIR, 'renderer.ts'), 'utf8')
      .replace(/^import .*from "\.\/reminder-message\.js";$/m, '')
      .replace(/^import .*from "\.\/refused-time-notice\.js";$/m, '')
      .replace(/^import \{[^}]*\} from "\.\/idle-hold\.js";$/m, '')
      .replace(/^import .*from "\.\/app-stop\.js";$/m, '')
      .replace(/^import .*from "\.\/stop-reason\.js";$/m, '');
  const fastSource = source
    .replace(
      'const STATUS_POLL_INTERVAL_MS = 15_000;',
      `const STATUS_POLL_INTERVAL_MS = ${pollMs};`,
    )
    .replace(
      'const IDLE_POLL_INTERVAL_MS = 10_000;',
      `const IDLE_POLL_INTERVAL_MS = ${idlePollMs};`,
    );
  // Guards the guard: a renamed constant would silently keep the 15s cadence.
  expect(fastSource).not.toBe(source);
  // A window onto one renderer variable, appended inside its own scope: see
  // `idleRestartInFlight` below.
  const probedSource = `${fastSource}\n(window as any).__idleRestartInFlight = () => idleRestartInFlight;\n`;
  return ts
    .transpileModule(probedSource, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    })
    .outputText.replace(/^export \{\};?$/m, '');
}

function rendererMarkup(): string {
  return readFileSync(join(RENDERER_DIR, 'index.html'), 'utf8').replace(
    /<script[\s\S]*?<\/script>/g,
    '',
  );
}

const PROJECT = { id: 'p1', name: 'Project One', colour: '#000000', client: null };
const UNREACHABLE = { ok: false, message: 'Could not reach the server at https://api.hiday.io.' };
/** What main's `callDeviceApi` hands back for a revoked (or locally cleared) session. */
const SIGNED_OUT = {
  ok: false,
  message: "You've been signed out — please log in to continue.",
  unauthorized: true,
  status: 401,
};

interface Scenario {
  /** How many leading `listProjects` calls fail as if the network were down. */
  failingProjectLoads: number;
  projects?: (typeof PROJECT)[];
  /** How many leading `idlePolicy` calls fail as if the network were down. */
  failingIdlePolicyLoads?: number;
  /** A timer already running server-side, e.g. started from the web console. */
  runningElsewhere?: boolean;
  /** Overrides the shrunk poll cadence — a long one means no retry fires on its own. */
  pollMs?: number;
  /** The idle check's own cadence, for a test that wants idle to fire while status polls do not. */
  idlePollMs?: number;
  /** How far the server's count of each entry falls short of this device's clock. */
  serverShortfallSeconds?: number;
  /** The organisation's idle handling; one that never fires unless a test says otherwise. */
  idlePolicy?: { handling: 'off' | 'flag' | 'auto_subtract'; thresholdMinutes: number };
  /** An idle hold main kept on disk from before launch — a sleep, or a relaunch. */
  storedHold?: {
    projectId: string | null;
    taskId: string | null;
    idleStartedAt: string;
    returnedAt: string | null;
    reason: 'timeout' | 'sleep';
  };
  /** Whether the organisation tracks time against Projects; on unless a test says otherwise. */
  projectsEnabled?: boolean;
  /** A daily/weekly work time limit the server reports as already reached. */
  limitReached?: { kind: 'daily' | 'weekly'; limitHours: number };
  /** What main answers when asked whether this launch should start the timer itself. */
  autoStartDue?: boolean;
  /** Screenshots on, on Wayland, where the grant behind them is per screen setup. */
  waylandScreenshots?: boolean;
  /** A stop main made itself as it went away last time, still to be explained. */
  appStopNotice?: { reason: 'update' | 'shutdown' | 'crash'; at: string };
  /**
   * How far back the server dates the first plain Start. Zero unless a test says
   * otherwise; an idle test wants a timer that has been running a while,
   * or its idle stretch reaches back before the timer began.
   */
  startedMinutesAgo?: number;
  /** Holds every `completedTotals` answer back until the test calls `releaseTotals()`. */
  holdTotals?: boolean;
  /** Holds every `listProjects` answer back until the test calls `releaseProjectList()`. */
  holdProjectList?: boolean;
  /** Today's worked seconds as this machine last saved them; none unless a test says so. */
  savedTodayWorkedSeconds?: number;
}

function launch(scenario: Scenario) {
  const dom = new JSDOM(rendererMarkup(), { runScripts: 'outside-only', pretendToBeVisual: true });
  const window = dom.window as unknown as Window & {
    api: unknown;
    eval: (code: string) => void;
    Date: DateConstructor;
  };

  /**
   * Main's side of the auto-start decision: it says yes at most once,
   * spending the occasion (this day, this power-on) as it answers. A new
   * day or a new power-on re-arms it — `rearmAutoStart()` here.
   */
  let autoStartArmed = scenario.autoStartDue ?? false;

  // The renderer's clock, moved forward by `advanceClock` so a test can let
  // minutes pass without waiting for them.
  const clock = { offsetMs: 0 };
  const now = () => Date.now() + clock.offsetMs;
  const RealDate = window.Date;
  window.Date = class extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(now());
      else super(...(args as [string]));
    }
    static now() {
      return now();
    }
  } as DateConstructor;

  const calls = {
    listProjects: 0,
    completedTotals: 0,
    start: 0,
    status: 0,
    idlePolicy: 0,
    autoStartDue: 0,
    /** The project each start named, in order. */
    startedWith: [] as (string | null)[],
    pause: 0,
    /** The project each switch named, in order. */
    switchedTo: [] as (string | null)[],
    /** Bodies passed to main's raise-the-window alert. */
    trackingAlerts: [] as string[],
    /** Bodies passed to the tray's quiet start/stop notification. */
    timerNotices: [] as string[],
    /** How many times the renderer asked main to bring the window forward. */
    shows: 0,
    /** Prompts the renderer asked main to get attention for (notify if busy, raise if away). */
    surfaces: [] as { title: string; body: string }[],
    /** The backdated start each start asked for, in order — undefined for "now". */
    startedAt: [] as (string | undefined)[],
    /** Idle seconds sent with each start: a Keep's way of flagging the gap for admins. */
    startedIdleSeconds: [] as (number | undefined)[],
    /** The backdated end each stop asked for, in order. */
    stoppedAt: [] as (string | undefined)[],
  };
  /** Seconds since the last keyboard or mouse input, as main would report it. */
  const idle = { seconds: 0 };
  /** What main reports about screen access — Wayland, screenshots on, unless a test says otherwise. */
  const permission = {
    screenshotsEnabled: scenario.waylandScreenshots ?? false,
    granted: true,
  };
  const screensChangedListeners: (() => void)[] = [];
  let heldIdle = scenario.storedHold ?? null;
  const wakeListeners: (() => void)[] = [];
  const appStoppedListeners: ((notice: { reason: 'sleep'; at: string }) => void)[] = [];
  const entry = {
    id: 'e1',
    projectId: PROJECT.id as string | null,
    taskId: null,
    startedAt: new Date().toISOString(),
    endedAt: null,
    pausedAt: null,
    pausedSeconds: 0,
  };
  let running: typeof entry | null = scenario.runningElsewhere ? entry : null;
  let entrySeq = 1;
  const reopenListeners: (() => void)[] = [];
  // `unknown`: the older tests pass a bare string, the newer the reminder
  // main really sends.
  const reminderListeners: ((reminder: unknown) => void)[] = [];
  const closeRequestListeners: (() => void)[] = [];
  const trayToggleListeners: (() => void)[] = [];
  const trayTrackProjectListeners: ((projectId: string) => void)[] = [];
  const traySignOutListeners: (() => void)[] = [];
  const syncBacklogListeners: ((message: string | null) => void)[] = [];
  const completed: {
    id: string;
    projectId: string | null;
    durationSeconds: number;
  }[] = [];
  /** Seconds the running entry has on the server's books. */
  const serverWorkedSeconds = () =>
    running
      ? Math.max(
          0,
          Math.floor((now() - new Date(running.startedAt).getTime()) / 1000) -
            (scenario.serverShortfallSeconds ?? 0),
        )
      : 0;
  /** Flip `revoked` mid-test to sign the device out server-side, and set
   * `limitReached` mid-test to have the next poll report a work limit. */
  const server = {
    revoked: false,
    /** Set mid-test to have every start refused, as a work limit would. */
    refuseStarts: false,
    /** Set mid-test to have the day's totals answered from main's cache, as offline. */
    totalsFromCache: false,
    /** What that refusal answers with — 403 is the one that opens a dialog of its own. */
    refuseStartStatus: 409,
    /** Set mid-test to have starts queued rather than sent, as they are with no connection. */
    queueStarts: false,
    /** Set mid-test to have the status read fail outright, as a wake on a dead network does. */
    statusThrows: false,
    /**
     * What `status` reports as the running entry's worked seconds. Set to
     * stand in for the cache's projection, which belongs to the entry that
     * ended rather than the one running now.
     */
    workedSecondsOverride: null as number | null,
    limitReached: scenario.limitReached ?? null as
      | { kind: 'daily' | 'weekly'; limitHours: number }
      | null,
  };
  const ok = <T>(data: T) =>
    Promise.resolve(server.revoked ? SIGNED_OUT : { ok: true, data });
  /** Answers a scenario holds back, each run against the server as it is at release. */
  const held = {
    totals: { open: scenario.holdTotals ?? false, waiting: [] as (() => void)[] },
    projects: { open: scenario.holdProjectList ?? false, waiting: [] as (() => void)[] },
  };
  const answerOrHold = <T>(gate: (typeof held)['totals'], answer: () => Promise<T>) =>
    gate.open
      ? new Promise<T>((resolve) => gate.waiting.push(() => void answer().then(resolve)))
      : answer();
  const release = (gate: (typeof held)['totals']) => {
    gate.open = false;
    for (const answer of gate.waiting.splice(0)) answer();
  };

  const serverTotals = () => {
    const byProject = new Map<string, number>();
    for (const entry of completed) {
      if (entry.projectId === null || entry.durationSeconds === null) continue;
      byProject.set(
        entry.projectId,
        (byProject.get(entry.projectId) ?? 0) + entry.durationSeconds,
      );
    }
    const workedSeconds = completed.reduce(
      (sum, entry) => sum + (entry.durationSeconds ?? 0),
      0,
    );
    return ok({
      workedSeconds,
      deviceSeconds: workedSeconds,
      projects: [...byProject].map(([projectId, seconds]) => ({
        projectId,
        seconds,
      })),
    });
  };

  window.api = {
    trackingAlert: (body: string) => {
      calls.trackingAlerts.push(body);
      return Promise.resolve();
    },
    getStatus: () =>
      Promise.resolve({ loggedIn: true, email: 'a@b.c', name: 'A', organisationName: 'Org' }),
    auth: {
      startPairing: () => ok({}),
      pairingStatus: () => Promise.resolve({ status: 'pending' }),
    },
    server: {
      get: () =>
        Promise.resolve({
          url: 'http://localhost:3001',
          isDefault: true,
          canEdit: true,
        }),
      set: (url: string) => Promise.resolve({ ok: true, url }),
      reset: () =>
        Promise.resolve({
          url: 'http://localhost:3001',
          isDefault: true,
          canEdit: true,
        }),
    },
    logout: () => Promise.resolve({ loggedIn: false }),
    tracking: {
      projectsSetting: () => ok({ projectsEnabled: scenario.projectsEnabled ?? true }),
      listProjects: () => {
        calls.listProjects += 1;
        if (!server.revoked && calls.listProjects <= scenario.failingProjectLoads) {
          return Promise.resolve(UNREACHABLE);
        }
        return answerOrHold(held.projects, () => ok(scenario.projects ?? [PROJECT]));
      },
      listTasks: () => ok({ tasks: [] }),
      start: (
        projectId: string | null,
        _taskId?: string | null,
        startedAt?: string,
        idleSeconds?: number,
      ) => {
        if (server.refuseStarts) {
          return Promise.resolve({
            ok: false,
            message: 'You have reached your daily limit.',
            status: server.refuseStartStatus,
          });
        }
        calls.start += 1;
        calls.startedWith.push(projectId);
        calls.startedAt.push(startedAt);
        calls.startedIdleSeconds.push(idleSeconds);
        const started = {
          ...entry,
          projectId,
          id: `e${++entrySeq}`,
          // Honoured as the backend honours it: a Keep asks to start again
          // back where input stopped, so the entry really is minutes old.
          startedAt:
            startedAt ??
            // The first Start only: later ones are the person starting again.
            new Date(
              now() - (calls.start === 1 ? (scenario.startedMinutesAgo ?? 0) : 0) * MINUTE_MS,
            ).toISOString(),
        };
        if (!server.revoked) running = started;
        // An offline start is queued and answered from here, with the time
        // it was pressed — `fromCache` is how the renderer knows.
        if (server.queueStarts) {
          return Promise.resolve({ ok: true, data: started, fromCache: true });
        }
        return ok(started);
      },
      switchTo: (projectId: string | null) => {
        calls.switchedTo.push(projectId);
        return ok(entry);
      },
      stop: (endedAt?: string) => {
        calls.stoppedAt.push(endedAt);
        const ended = { ...(running ?? entry), endedAt: endedAt ?? new Date(now()).toISOString() };
        if (!server.revoked && running) {
          completed.push({
            id: running.id,
            projectId: running.projectId,
            durationSeconds: Math.max(
              0,
              Math.floor(
                (new Date(ended.endedAt).getTime() -
                  new Date(running.startedAt).getTime()) /
                  1000,
              ),
            ),
          });
          running = null;
        }
        return ok(ended);
      },
      status: () => {
        calls.status += 1;
        if (server.statusThrows) return Promise.reject(new Error('no network'));
        return ok({
          entry: running,
          now: new Date(now()).toISOString(),
          workedSeconds: server.workedSecondsOverride ?? serverWorkedSeconds(),
          ...(server.limitReached ? { limitReached: server.limitReached } : {}),
        });
      },
      // Pausing ends the entry, as the backend does now.
      pause: () => {
        calls.pause += 1;
        const ended = { ...(running ?? entry), endedAt: new Date(now()).toISOString() };
        if (!server.revoked && running) {
          completed.push({
            id: running.id,
            projectId: running.projectId,
            durationSeconds: serverWorkedSeconds(),
          });
          running = null;
        }
        return ok(ended);
      },
      resume: () => ok(entry),
      lastProject: () => Promise.resolve(null),
      // Nothing was left running by a crash in these scenarios — the
      // recovery prompt has its own tests.
      // Capture is not paused in these scenarios — the trust window has
      // its own tests.
      capturePaused: () => Promise.resolve(false),
      // Nothing is backed up in these scenarios — the backlog rule has
      // its own tests.
      syncBacklog: () => Promise.resolve(null),
      recoveredTimer: () => Promise.resolve(null),
      appStopNotice: () => Promise.resolve(scenario.appStopNotice ?? null),
      onAppStopped: (listener: (notice: { reason: 'sleep'; at: string }) => void) => {
        appStoppedListeners.push(listener);
      },
      answerRecoveredTimer: () => Promise.resolve(),
      entriesBetween: () => ok(completed),
      // The server's overlap-aware totals; these scenarios never overlap, so
      // a plain sum is what it would answer.
      completedTotals: () => {
        calls.completedTotals += 1;
        if (server.totalsFromCache) {
          return serverTotals().then((result) => ({ ...result, fromCache: true }));
        }
        return answerOrHold(held.totals, serverTotals);
      },
      savedTodayTotals: () =>
        Promise.resolve(
          scenario.savedTodayWorkedSeconds === undefined
            ? null
            : {
                workedSeconds: scenario.savedTodayWorkedSeconds,
                deviceSeconds: scenario.savedTodayWorkedSeconds,
                projects: [],
              },
        ),
      autoStartDue: () => {
        calls.autoStartDue += 1;
        const due = autoStartArmed;
        autoStartArmed = false;
        return Promise.resolve(due);
      },
      idlePolicy: () => {
        calls.idlePolicy += 1;
        if (!server.revoked && calls.idlePolicy <= (scenario.failingIdlePolicyLoads ?? 0)) {
          return Promise.resolve(UNREACHABLE);
        }
        return ok(scenario.idlePolicy ?? { handling: 'ignore', thresholdMinutes: 5 });
      },
      permissionStatus: () =>
        ok({
          windowTrackingEnabled: false,
          screenshotsEnabled: permission.screenshotsEnabled,
          platform: 'linux',
          screenRecordingGranted: permission.granted,
          accessibilityGranted: true,
          inputCountsNeedAccess: false,
          accessibilityGuidance: '',
          waylandUnsupported: permission.screenshotsEnabled,
        }),
      requestScreenRecordingAccess: () => Promise.resolve(),
      openPrivacySettings: () => Promise.resolve(),
    },
    idle: {
      seconds: () => Promise.resolve(idle.seconds),
      hold: () => Promise.resolve(heldIdle),
      setHold: (hold: NonNullable<typeof heldIdle>) => {
        heldIdle = hold;
        return Promise.resolve();
      },
      markReturned: (at: string) => {
        if (heldIdle && heldIdle.returnedAt === null) heldIdle = { ...heldIdle, returnedAt: at };
        return Promise.resolve(heldIdle);
      },
      clearHold: () => {
        heldIdle = null;
        return Promise.resolve();
      },
      onWake: (listener: () => void) => {
        wakeListeners.push(listener);
      },
    },
    urlCapture: { timerStateChanged: () => {} },
    windowControls: {
      minimise: async () => {},
      show: () => {
        calls.shows += 1;
        return Promise.resolve();
      },
      surface: (copy: { title: string; body: string }) => {
        calls.surfaces.push(copy);
        return Promise.resolve();
      },
      timerNotice: (body: string) => {
        calls.timerNotices.push(body);
        return Promise.resolve();
      },
      close: async () => {},
      setMode: async () => {},
      onTrackingNotice: () => {},
      onRefusedTime: () => {},
      onCapturePaused: () => {},
      onScreensChanged: (listener: () => void) => {
        screensChangedListeners.push(listener);
      },
      onSyncBacklog: (listener: (message: string | null) => void) => {
        syncBacklogListeners.push(listener);
      },
      // The quit drain has its own tests; nothing is uploading here.
      onSyncDraining: () => {},
      closeSyncDraining: () => {},
      onTrayToggleTimer: (listener: () => void) => {
        trayToggleListeners.push(listener);
      },
      onTrayTrackProject: (listener: (projectId: string) => void) => {
        trayTrackProjectListeners.push(listener);
      },
      onTraySignOut: (listener: () => void) => {
        traySignOutListeners.push(listener);
      },
      onTrackingReminder: (listener: (reminder: unknown) => void) => {
        reminderListeners.push(listener);
      },
      onReopened: (listener: () => void) => {
        reopenListeners.push(listener);
      },
      onSurfaced: () => {},
      onCloseRequested: (listener: () => void) => {
        closeRequestListeners.push(listener);
      },
      answerClose: async () => {},
    },
    setup: {
      browserRestartPrompt: () =>
        Promise.resolve({ show: false, names: [], manual: [], warnings: [] }),
      continueFromBrowserRestart: async () => {},
    },
    update: {
      status: () => Promise.resolve({ updateAvailable: false }),
      openReleasesPage: async () => {},
      autoStatus: () => Promise.resolve({ phase: 'idle' }),
    },
  };

  window.eval(
    rendererScript(
      scenario.pollMs ?? FAST_POLL_MS,
      scenario.idlePollMs ?? scenario.pollMs ?? FAST_POLL_MS,
    ),
  );

  const document = dom.window.document;
  /** "HH:MM:SS" on the main timer, as seconds. */
  const secondsIn = (id: string) => {
    const [h, m, s] = document.getElementById(id)!.textContent.split(':').map(Number);
    return h * 3600 + m * 60 + s;
  };
  /** "HH:MM:SS" on the main timer, as seconds. */
  const timerSeconds = () => secondsIn('timer-display');
  return {
    calls,
    server,
    timerSeconds,
    /** The day's total across every Project, as seconds: the dashboard's "Worked today". */
    todayTotalSeconds: () => secondsIn('today-total'),
    /** Main's upload warning: its text, or null once everything has gone up. */
    syncBacklog: (message: string | null) =>
      syncBacklogListeners.forEach((listener) => listener(message)),
    syncBacklogDialogVisible: () => !document.getElementById('sync-backlog-dialog')!.hidden,
    syncBacklogBannerText: () => {
      const banner = document.getElementById('sync-backlog')!;
      return banner.hidden ? null : banner.textContent;
    },
    /** Main's idle reading from now on. */
    setIdleSeconds: (seconds: number) => {
      idle.seconds = seconds;
    },
    /** What main has on disk. */
    heldIdle: () => heldIdle,
    /** Main putting a hold on disk, as it does when the machine goes to sleep. */
    holdForSleep: (hold: NonNullable<typeof heldIdle>) => {
      heldIdle = hold;
      running = null;
    },
    /** The machine waking: main records the return and tells the renderer. */
    wake: () => {
      if (heldIdle && heldIdle.returnedAt === null) {
        heldIdle = { ...heldIdle, returnedAt: new Date(now()).toISOString() };
      }
      wakeListeners.forEach((listener) => listener());
    },
    /** Main stopping the timer itself with no hold to settle, then saying so. */
    appStopped: (notice: { reason: 'sleep'; at: string }) => {
      running = null;
      appStoppedListeners.forEach((listener) => listener(notice));
    },
    /** A new day, or a new power-on: main would answer yes once more. */
    rearmAutoStart: () => {
      autoStartArmed = true;
    },
    idlePromptVisible: () => !document.getElementById('idle-prompt')!.hidden,
    autoStartNoticeVisible: () =>
      !document.getElementById('auto-start-notice')!.hidden,
    autoStartMessage: () =>
      document.getElementById('auto-start-message')!.textContent,
    clickAutoStartStop: () => document.getElementById('auto-start-stop')!.click(),
    clickAutoStartOk: () => document.getElementById('auto-start-ok')!.click(),
    /** Main's answer to "is screen access granted" for the screens connected now. */
    setScreenAccessGranted: (granted: boolean) => {
      permission.granted = granted;
    },
    /** Main saying the screens changed — the lid closed on a monitor, say. */
    screensChanged: () => screensChangedListeners.forEach((listener) => listener()),
    screenAccessBannerVisible: () => !document.getElementById('screen-recording-banner')!.hidden,
    /** The passing line above the timer — what it says, or null while hidden. */
    idleNotice: () => {
      const el = document.getElementById('idle-notice')!;
      return el.hidden ? null : el.textContent;
    },
    /** The "timer stopped" notice — what it says, or null while hidden. */
    stoppedNotice: () => {
      const el = document.getElementById('stopped-notice')!;
      return el.hidden ? null : document.getElementById('stopped-notice-message')!.textContent;
    },
    clickDismissStoppedNotice: () => document.getElementById('stopped-notice-dismiss')!.click(),
    /** A timer appearing from somewhere else, started at a time of its own. */
    startElsewhereAt: (startedAt: string) => {
      running = { ...entry, id: `e${++entrySeq}`, startedAt };
    },
    /** Main losing its copy of the hold, as a stray poll's clear does. */
    dropHold: () => {
      heldIdle = null;
    },
    /** The renderer has applied a running timer. */
    rendererShowsRunning: () => document.getElementById('timer-card')!.classList.contains('is-running'),
    /**
     * Whether a Keep/Discard/wake restart is still finishing — the
     * renderer's own guard, through the probe `rendererScript` appends. A
     * status poll can show the timer running and clear the hold first, so
     * nothing on the page says the restart's own tail (totals, then
     * `setRunning`) is done.
     */
    idleRestartInFlight: () =>
      (window as unknown as { __idleRestartInFlight: () => boolean }).__idleRestartInFlight(),
    idleMessage: () => document.getElementById('idle-banner-message')!.textContent,
    /** The refusal line inside the idle question — what it says, or null while hidden. */
    idleError: () => {
      const el = document.getElementById('idle-error')!;
      return el.hidden ? null : el.textContent;
    },
    clickKeepIdle: () => document.getElementById('idle-keep-button')!.click(),
    clickDiscardIdle: () => document.getElementById('idle-discard-button')!.click(),
    advanceClock: (ms: number) => {
      clock.offsetMs += ms;
    },
    /** Main asking the renderer how a close should go. */
    requestClose: () => closeRequestListeners.forEach((listener) => listener()),
    closePromptVisible: () => !document.getElementById('close-prompt')!.hidden,
    /** A Project picked under the tray's "Recent projects". */
    trayTrackProject: (projectId: string) =>
      trayTrackProjectListeners.forEach((listener) => listener(projectId)),
    /** The tray menu's own Start/Stop timer item. */
    trayToggleTimer: () => trayToggleListeners.forEach((listener) => listener()),
    /** The tray's Sign out, after its confirmation. */
    traySignOut: () => traySignOutListeners.forEach((listener) => listener()),
    /** Main's signal that the window came back from the tray. */
    reopen: () => reopenListeners.forEach((listener) => listener()),
    remind: (message: string) =>
      reminderListeners.forEach((listener) => listener(message)),
    /** The reminder as main sends it, with the stop Hi Day made itself, if any. */
    remindAfterStop: (lastStop: {
      reason: 'idle' | 'sleep' | 'shutdown' | 'daily_limit' | 'weekly_limit' | 'app_not_allowed';
      at: string;
      idleMinutes?: number;
      projectId: string | null;
      taskId: string | null;
    }) =>
      reminderListeners.forEach((listener) =>
        listener({ untrackedMinutes: 10, signedOut: false, workingHoursPerDay: 8, lastStop }),
      ),
    reminderText: () => document.getElementById('reminder-banner-message')!.textContent ?? '',
    reminderKeepOffered: () => {
      const keep = document.getElementById('reminder-keep-button');
      return keep !== null && !keep.hidden;
    },
    clickReminderKeep: () => document.getElementById('reminder-keep-button')!.click(),
    /** The server starts reporting a reached work limit from the next poll. */
    reportLimitReached: (limit: { kind: 'daily' | 'weekly'; limitHours: number }) => {
      server.limitReached = limit;
    },
    shrinkToSmallest: () => {
      document.getElementById('compact-button')!.click();
      document.getElementById('compact-shrink')!.click();
    },
    reminderVisible: () =>
      !document.getElementById('reminder-banner')!.hidden &&
      !document.getElementById('full-view')!.hidden,
    /** Same contract as `reminderVisible`: shown, and in the full window. */
    limitDialogVisible: () =>
      !document.getElementById('timer-blocked')!.hidden &&
      !document.getElementById('full-view')!.hidden,
    isRunning: () => running !== null,
    runningStartedAt: () => running?.startedAt ?? null,
    projectCount: () => document.getElementById('project-count')!.textContent,
    projectSectionsHidden: () =>
      document.getElementById('search-section')!.hidden &&
      document.getElementById('projects-section')!.hidden,
    taskTriggerHidden: () => document.getElementById('task-trigger')!.hidden,
    trackingName: () => document.getElementById('tracking-project-name')!.textContent,
    /** What the project row shows as tracked today. */
    projectTotal: (name: string) =>
      [...document.querySelectorAll('#project-list li')]
        .find((li) => li.textContent?.includes(name))
        ?.querySelector('.project-total')?.textContent ?? null,
    /** A finished entry made longer on the server — edited on the web, or manual time merged into it. */
    growCompleted: (index: number, seconds: number) => {
      completed[index].durationSeconds += seconds;
    },
    /** Today's total, as the stat shows it. */
    todayTotal: () => document.getElementById('today-total')!.textContent,
    /** Whether Today is still faded, waiting for the server's figure. */
    todayTotalFaded: () =>
      document.getElementById('today-total')!.classList.contains('is-loading'),
    releaseTotals: () => release(held.totals),
    releaseProjectList: () => release(held.projects),
    /** Time booked against a project from somewhere else — the web console. */
    addCompletedElsewhere: (projectId: string, durationSeconds: number) => {
      completed.push({
        id: `elsewhere-${completed.length + 1}`,
        projectId,
        durationSeconds,
      });
    },
    trackingError: () => {
      const el = document.getElementById('tracking-error')!;
      return el.hidden ? null : el.textContent;
    },
    syncStatus: () => document.getElementById('sync-status-label')!.textContent,
    visibleView: () =>
      [...document.querySelectorAll<HTMLElement>('#login-view, #status-view')].find(
        (el) => !el.hidden,
      )?.id,
    clickLogout: () => document.getElementById('logout-button')!.click(),
    clickPlay: () => document.getElementById('timer-toggle')!.click(),
    /** The toggle disables itself while a click is in flight and ignores clicks meanwhile. */
    playReady: () => !(document.getElementById('timer-toggle') as HTMLButtonElement).disabled,
    // A tick later, so work the app has in flight (a totals re-read after a
    // stop, say) settles before its document goes away.
    close: () => void settle(0).then(() => dom.window.close()),
  };
}

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls rather than sleeping a fixed time, so a slow CI runner can't flake it. */
async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) return; // let the assertions below report what's wrong
    await settle(10);
  }
}

/** Setup has finished: projects listed and the first status poll answered. */
async function waitForSetup(app: ReturnType<typeof launch>): Promise<void> {
  await waitFor(() => app.projectCount() !== '0' && app.calls.status > 0 && app.playReady());
}

/**
 * An idle restart has finished in the renderer, not just reached the
 * server. Closing the window on the server's word alone left the restart's
 * tail — the totals refresh, then `setRunning` — running against a
 * torn-down document, which CI reported as unhandled rejections.
 */
async function waitForIdleRestart(app: ReturnType<typeof launch>): Promise<void> {
  await waitFor(
    () =>
      app.isRunning() &&
      app.heldIdle() === null &&
      app.rendererShowsRunning() &&
      !app.idleRestartInFlight(),
  );
}

/** The timer never starts on its own — the person presses play. */
async function startTimer(app: ReturnType<typeof launch>): Promise<void> {
  await waitForSetup(app);
  app.clickPlay();
  await waitFor(() => app.isRunning() && app.playReady());
}

describe('renderer leaves the timer stopped at launch', () => {
  it('does not start the timer when the app opens', async () => {
    const app = launch({ failingProjectLoads: 0 });
    await waitForSetup(app);
    await settle(FAST_POLL_MS * 3);

    expect(app.calls.start).toBe(0);
    expect(app.isRunning()).toBe(false);
    app.close();
  });

  it('starts only when play is pressed', async () => {
    const app = launch({ failingProjectLoads: 0 });
    await startTimer(app);

    expect(app.calls.start).toBe(1);
    expect(app.isRunning()).toBe(true);
    app.close();
  });
});

describe('renderer starts the timer when the machine comes on', () => {
  // Nobody has touched anything since before the timer started itself, so
  // input stopped before it began. A stop dated there was refused by the
  // server ("End time must be after the start time") and the time reported
  // as not saved.
  it('never dates the idle stop before the timer it started itself', async () => {
    const app = launch({
      failingProjectLoads: 0,
      autoStartDue: true,
      idlePolicy: { handling: 'flag', thresholdMinutes: 20 },
    });
    await waitFor(() => app.isRunning() && app.autoStartNoticeVisible());
    const startedAt = app.runningStartedAt()!;

    app.setIdleSeconds(25 * 60);
    await waitFor(() => app.idlePromptVisible());
    // "You're now tracking time" is out of date once it stops, and sat over the question.
    expect(app.autoStartNoticeVisible()).toBe(false);

    expect(app.calls.stoppedAt).toHaveLength(1);
    expect(app.calls.stoppedAt[0]).toBe(startedAt);
    app.close();
  });

  it('starts on the Project play would have used, and says so', async () => {
    const app = launch({ failingProjectLoads: 0, autoStartDue: true });
    await waitFor(() => app.isRunning() && app.autoStartNoticeVisible());

    expect(app.calls.startedWith).toEqual([PROJECT.id]);
    expect(app.autoStartMessage()).toContain('Project One');
    app.close();
  });

  it('starts with no Project where the organisation has none', async () => {
    const app = launch({
      failingProjectLoads: 0,
      autoStartDue: true,
      projectsEnabled: false,
    });
    await waitFor(() => app.isRunning() && app.autoStartNoticeVisible());

    expect(app.calls.startedWith).toEqual([null]);
    expect(app.autoStartMessage()).toBe("You're now tracking time.");
    app.close();
  });

  it('offers one click to undo it', async () => {
    const app = launch({ failingProjectLoads: 0, autoStartDue: true });
    await waitFor(() => app.isRunning() && app.autoStartNoticeVisible());

    app.clickAutoStartStop();
    await waitFor(() => !app.isRunning() && app.playReady());

    expect(app.autoStartNoticeVisible()).toBe(false);
    expect(app.calls.timerNotices.at(-1)).toBe('Stopped timer for Project One');
    app.close();
  });

  it('dismisses with OK, leaving the timer running', async () => {
    const app = launch({ failingProjectLoads: 0, autoStartDue: true });
    await waitFor(() => app.autoStartNoticeVisible());

    app.clickAutoStartOk();

    expect(app.autoStartNoticeVisible()).toBe(false);
    expect(app.isRunning()).toBe(true);
    app.close();
  });

  it('says why in the notification shelf when it is refused, and opens nothing', async () => {
    const app = launch({ failingProjectLoads: 0, autoStartDue: true });
    app.server.refuseStarts = true;
    app.server.refuseStartStatus = 403;
    await waitFor(() => app.calls.timerNotices.length > 0);

    expect(app.calls.timerNotices[0]).toContain('did not start automatically');
    expect(app.calls.timerNotices[0]).toContain('daily limit');
    // Nobody clicked anything, so nothing is put in front of them.
    expect(app.autoStartNoticeVisible()).toBe(false);
    expect(app.limitDialogVisible()).toBe(false);
    expect(app.isRunning()).toBe(false);
    app.close();
  });

  it('leaves a timer already running elsewhere alone', async () => {
    const app = launch({
      failingProjectLoads: 0,
      autoStartDue: true,
      runningElsewhere: true,
    });
    await waitForSetup(app);
    await settle(FAST_POLL_MS * 3);

    expect(app.calls.start).toBe(0);
    expect(app.autoStartNoticeVisible()).toBe(false);
    app.close();
  });

  it('lets an idle question found at launch be answered first', async () => {
    const app = launch({
      failingProjectLoads: 0,
      autoStartDue: true,
      idlePolicy: { handling: 'flag', thresholdMinutes: 20 },
      storedHold: {
        projectId: PROJECT.id,
        taskId: null,
        idleStartedAt: new Date(Date.now() - 90 * MINUTE_MS).toISOString(),
        returnedAt: null,
        reason: 'sleep',
      },
    });
    await waitFor(() => app.idlePromptVisible());
    await settle(FAST_POLL_MS * 3);

    expect(app.autoStartNoticeVisible()).toBe(false);
    expect(app.calls.start).toBe(0);
    // Asked all the same: main spends the power-on as it answers, so the
    // start this displaced cannot turn up at a sign-in hours later.
    expect(app.calls.autoStartDue).toBe(1);
    app.close();
  });

  // Autostart at OS login routinely beats the network up. Main is not
  // asked until the projects are in, so the start lands on the retry.
  it('still starts once a setup that failed at launch comes good', async () => {
    const app = launch({ failingProjectLoads: 1, autoStartDue: true });
    await waitFor(() => app.isRunning() && app.autoStartNoticeVisible());

    expect(app.calls.startedWith).toEqual([PROJECT.id]);
    app.close();
  });

  // Opening the lid in the morning is the only moment the app gets: the
  // machine never went off, so nothing relaunches and setup never reruns.
  it('starts on waking, where a new day begins without a launch', async () => {
    const app = launch({ failingProjectLoads: 0 });
    await waitForSetup(app);
    expect(app.calls.start).toBe(0);

    app.rearmAutoStart();
    app.wake();
    await waitFor(() => app.isRunning() && app.autoStartNoticeVisible());

    expect(app.calls.startedWith).toEqual([PROJECT.id]);
    app.close();
  });

  // Whatever reruns setup — a sign-in, a Projects setting flipping, the
  // retry above — gets one answer between them.
  it('starts once however often setup runs', async () => {
    const app = launch({ failingProjectLoads: 0, autoStartDue: true });
    await waitFor(() => app.isRunning() && app.autoStartNoticeVisible());
    app.clickAutoStartOk();

    app.trayToggleTimer();
    await waitFor(() => !app.isRunning());
    await settle(FAST_POLL_MS * 3);

    expect(app.calls.startedWith).toEqual([PROJECT.id]);
    expect(app.autoStartNoticeVisible()).toBe(false);
    app.close();
  });
});

describe('renderer tracking setup recovers from a failed first load', () => {
  it('loads projects once the server becomes reachable', async () => {
    const app = launch({ failingProjectLoads: 1 });
    await waitForSetup(app);

    expect(app.projectCount()).toBe('1');
    expect(app.isRunning()).toBe(false);
    expect(app.trackingError()).toBeNull();
    app.close();
  });

  it('keeps retrying through several failures', async () => {
    const app = launch({ failingProjectLoads: 4 });
    await waitForSetup(app);

    expect(app.projectCount()).toBe('1');
    app.close();
  });

  /**
   * An unreachable server is a supported state, not a fault
   * (docs/adr/0025-...): nothing has gone wrong and there is nothing for
   * the person to do, so the red line above the timer stays empty and the
   * sync line carries it instead. What must never come back is the
   * original bug this file exists for — reporting it as "No projects are
   * available", which blames the account for the network.
   */
  it('says it cannot reach Hi Day in the sync line, not as an error', async () => {
    const app = launch({ failingProjectLoads: Number.POSITIVE_INFINITY });
    await waitFor(() => app.calls.listProjects >= 2);

    expect(app.trackingError()).toBeNull();
    expect(app.syncStatus()).toContain("Can't reach Hi Day");
    expect(app.calls.start).toBe(0);
    app.close();
  });

  it('stops retrying once signed out', async () => {
    const app = launch({ failingProjectLoads: Number.POSITIVE_INFINITY });
    await settle(FAST_POLL_MS / 2);
    app.clickLogout();
    await settle(FAST_POLL_MS);
    const callsAtSignOut = app.calls.listProjects;
    await settle(FAST_POLL_MS * 6);

    expect(app.calls.listProjects).toBe(callsAtSignOut);
    expect(app.visibleView()).toBe('login-view');
    app.close();
  });

  it('does not stack status polling after recovering', async () => {
    const control = launch({ failingProjectLoads: 0 });
    const recovered = launch({ failingProjectLoads: 3 });
    await waitFor(() => recovered.calls.idlePolicy > 0 && control.calls.idlePolicy > 0);
    await settle(FAST_POLL_MS * 2);

    const controlBaseline = control.calls.status;
    const recoveredBaseline = recovered.calls.status;
    await settle(FAST_POLL_MS * 10);
    const controlRate = control.calls.status - controlBaseline;
    const recoveredRate = recovered.calls.status - recoveredBaseline;

    // One interval each — a duplicated interval would roughly double it.
    expect(recoveredRate).toBeLessThanOrEqual(controlRate + 2);
    expect(recovered.calls.idlePolicy).toBeGreaterThanOrEqual(1);
    control.close();
    recovered.close();
  });

  it('adopts a timer already running elsewhere instead of starting one', async () => {
    const app = launch({ failingProjectLoads: 2, runningElsewhere: true });
    await waitFor(() => app.projectCount() === '1' && app.calls.status > 0);
    await settle(FAST_POLL_MS);

    expect(app.projectCount()).toBe('1');
    expect(app.calls.start).toBe(0);
    app.close();
  });

  it('shows the not-tracking reminder even from the smallest view', async () => {
    const app = launch({ failingProjectLoads: 0 });
    await waitFor(() => app.calls.status > 0 && app.playReady());
    app.shrinkToSmallest();

    app.remind('You have not started tracking — 10 minutes untracked.');

    expect(app.reminderVisible()).toBe(true);
    app.close();
  });

  it('shows the work-limit dialog at full size even from the smallest view', async () => {
    const app = launch({ failingProjectLoads: 0 });
    await waitFor(() => app.calls.status > 0 && app.playReady());
    app.shrinkToSmallest();

    const raisedBefore = app.calls.shows;

    app.reportLimitReached({ kind: 'daily', limitHours: 8 });
    await waitFor(() => app.limitDialogVisible());

    expect(app.limitDialogVisible()).toBe(true);
    // Shown in the window; never forced in front of someone's work.
    expect(app.calls.shows).toBe(raisedBefore);
    app.close();
  });

  it('still says "No projects" when the account genuinely has none', async () => {
    const app = launch({ failingProjectLoads: 0, projects: [] });
    await waitFor(() => app.calls.status > 0 && app.playReady());
    app.clickPlay();
    await waitFor(() => app.trackingError() !== null);

    expect(app.trackingError()).toBe('No projects are available to track time against.');
    app.close();
  });
});

describe('renderer idle policy', () => {
  it('refetches the idle policy on a later poll when the first load failed', async () => {
    const app = launch({ failingProjectLoads: 0, failingIdlePolicyLoads: 1 });
    await waitFor(() => app.calls.idlePolicy >= 2);

    expect(app.calls.idlePolicy).toBeGreaterThanOrEqual(2);
    app.close();
  });

  it('stops refetching once the idle policy has loaded', async () => {
    const app = launch({ failingProjectLoads: 0, failingIdlePolicyLoads: 1 });
    await waitFor(() => app.calls.idlePolicy >= 2);
    const callsOnceLoaded = app.calls.idlePolicy;
    await settle(FAST_POLL_MS * 6);

    expect(app.calls.idlePolicy).toBe(callsOnceLoaded);
    app.close();
  });
});

describe('renderer asks for login before the timer can start on an ended session', () => {
  it('shows the login view at launch instead of starting the timer', async () => {
    const app = launch({ failingProjectLoads: 0 });
    app.server.revoked = true;
    await waitFor(() => app.visibleView() === 'login-view');

    expect(app.visibleView()).toBe('login-view');
    expect(app.isRunning()).toBe(false);
    app.close();
  });

  it('shows the login view when play is pressed after the session ended', async () => {
    // Long poll: nothing but the click itself can discover the sign-out.
    const app = launch({ failingProjectLoads: 0, pollMs: 60_000 });
    await startTimer(app);
    app.clickPlay(); // pause
    await waitFor(() => !app.isRunning() && app.playReady());
    app.server.revoked = true;
    app.clickPlay();
    await waitFor(() => app.visibleView() === 'login-view');

    expect(app.visibleView()).toBe('login-view');
    expect(app.isRunning()).toBe(false);
    app.close();
  });

  it('checks the session when play is pressed while projects never loaded', async () => {
    // Long poll: the scheduled retry won't fire, so the click must reach the server.
    const app = launch({ failingProjectLoads: Number.POSITIVE_INFINITY, pollMs: 60_000 });
    await waitFor(() => app.trackingError() !== null);
    app.server.revoked = true;
    app.clickPlay();
    await waitFor(() => app.visibleView() === 'login-view');

    expect(app.visibleView()).toBe('login-view');
    expect(app.trackingError()).toBeNull();
    app.close();
  });

  it('starts the timer when play is pressed once the server is reachable again', async () => {
    const app = launch({ failingProjectLoads: 1, pollMs: 60_000 });
    await waitFor(() => app.trackingError() !== null);
    app.clickPlay();
    await waitFor(() => app.isRunning());

    expect(app.projectCount()).toBe('1');
    expect(app.isRunning()).toBe(true);
    app.close();
  });
});

describe("renderer picks up time added elsewhere", () => {
  it("adds it to the project it belongs to, without a restart", async () => {
    const app = launch({ failingProjectLoads: 0 });
    await waitFor(() => app.projectTotal('Project One') !== null);
    expect(app.projectTotal('Project One')).toBe('0:00');

    // An admin adds an hour to this project from the web console.
    app.addCompletedElsewhere('p1', 3600);

    await waitFor(() => app.projectTotal('Project One') === '1:00');
    app.close();
  });

});

describe("renderer's day total matches the dashboard", () => {
  const letPollsRun = async (app: ReturnType<typeof launch>) => {
    const polls = app.calls.status;
    await waitFor(() => app.calls.status >= polls + 3);
  };

  it('picks up a finished entry made longer on the web, without a restart', async () => {
    const app = launch({ failingProjectLoads: 0 });
    await startTimer(app);
    app.advanceClock(100_000);
    app.clickPlay(); // stop
    await waitFor(() => !app.isRunning() && app.playReady());
    await waitFor(() => app.todayTotalSeconds() === 100);

    // An admin moves its start 10 minutes earlier on the web.
    app.growCompleted(0, 600);
    // Past the re-read interval: in the app every 15 s poll is.
    app.advanceClock(15_000);

    await waitFor(() => app.todayTotalSeconds() === 700);
    expect(app.timerSeconds()).toBe(700);
    app.close();
  });

  it('drops the idle time an auto-subtract stop leaves off the server', async () => {
    const app = launch({
      failingProjectLoads: 0,
      idlePolicy: { handling: 'auto_subtract', thresholdMinutes: 20 },
      startedMinutesAgo: 60,
    });
    await startTimer(app);
    await waitFor(() => app.todayTotalSeconds() >= 60 * 60);

    // Idle for the last 25 minutes: the server books the 35 before it.
    app.setIdleSeconds(25 * 60);
    await waitFor(() => !app.isRunning());
    await letPollsRun(app);

    expect(Math.abs(app.todayTotalSeconds() - 35 * 60)).toBeLessThanOrEqual(2);
    expect(app.timerSeconds()).toBe(app.todayTotalSeconds());
    app.close();
  });

  it('keeps the idle minutes on the clock while the idle question waits', async () => {
    const app = launch({
      failingProjectLoads: 0,
      idlePolicy: { handling: 'flag', thresholdMinutes: 20 },
      startedMinutesAgo: 60,
    });
    await startTimer(app);
    await waitFor(() => app.todayTotalSeconds() >= 60 * 60);

    // The server books the 35 minutes before input stopped, but nothing is
    // answered yet.
    app.setIdleSeconds(25 * 60);
    await waitFor(() => app.idlePromptVisible());
    app.advanceClock(15_000);
    await letPollsRun(app);

    expect(app.todayTotalSeconds()).toBeGreaterThanOrEqual(60 * 60);
    app.close();
  });

  it("keeps this machine's count while the server can only be read from the cache", async () => {
    const app = launch({ failingProjectLoads: 0 });
    await startTimer(app);
    app.advanceClock(100_000);
    app.clickPlay(); // stop
    await waitFor(() => !app.isRunning() && app.playReady());
    await waitFor(() => app.todayTotalSeconds() === 100);

    app.server.totalsFromCache = true;
    app.growCompleted(0, 600);
    app.advanceClock(15_000);
    await letPollsRun(app);

    expect(app.todayTotalSeconds()).toBe(100);
    app.close();
  });
});

describe("renderer shows Today's time from the web on open", () => {
  it('fades Today until the server answers, then shows the day so far', async () => {
    const app = launch({ failingProjectLoads: 0, holdTotals: true });
    // An hour tracked on the web earlier today.
    app.addCompletedElsewhere('p1', 3600);
    await waitFor(() => app.calls.completedTotals > 0);
    await settle(50);

    // Waiting: a 0 is on screen, but faded so it doesn't read as "no time".
    expect(app.todayTotalFaded()).toBe(true);

    app.releaseTotals();
    await waitFor(() => app.todayTotal() === '01:00:00');
    expect(app.todayTotal()).toBe('01:00:00');
    expect(app.todayTotalFaded()).toBe(false);
    await waitForSetup(app);
    app.close();
  });

  it('shows the total saved earlier today at once, then the server figure', async () => {
    const app = launch({
      failingProjectLoads: 0,
      holdTotals: true,
      savedTodayWorkedSeconds: 3600,
    });
    // Since the app last saved its hour, half an hour more was tracked on the web.
    app.addCompletedElsewhere('p1', 5400);
    await waitFor(() => app.calls.completedTotals > 0);
    await settle(50);

    // The saved hour, straight away and not faded, while the server is asked.
    expect(app.todayTotal()).toBe('01:00:00');
    expect(app.todayTotalFaded()).toBe(false);

    app.releaseTotals();
    await waitFor(() => app.todayTotal() === '01:30:00');
    expect(app.todayTotal()).toBe('01:30:00');
    await waitForSetup(app);
    app.close();
  });

  it('asks for the totals while the project list is still loading', async () => {
    const app = launch({ failingProjectLoads: 0, holdProjectList: true });
    app.addCompletedElsewhere('p1', 3600);
    await waitFor(() => app.calls.listProjects > 0);
    await settle(50);

    // Not queued behind the list.
    expect(app.calls.completedTotals).toBeGreaterThan(0);

    app.releaseProjectList();
    await waitFor(() => app.todayTotal() === '01:00:00');
    expect(app.todayTotal()).toBe('01:00:00');
    expect(app.todayTotalFaded()).toBe(false);
    await waitForSetup(app);
    app.close();
  });
});

describe('renderer timer runs on the local clock', () => {
  /** Lets a few status polls land, each of which could overwrite the display. */
  const letPollsRun = async (app: ReturnType<typeof launch>) => {
    const polls = app.calls.status;
    await waitFor(() => app.calls.status >= polls + 3);
  };

  it('shows what the server booked once stopped, and carries on from there', async () => {
    const app = launch({ failingProjectLoads: 0, serverShortfallSeconds: 20 });
    await startTimer(app);

    app.advanceClock(100_000);
    await letPollsRun(app);
    expect(app.timerSeconds()).toBeGreaterThanOrEqual(100);
    expect(app.timerSeconds()).toBeLessThanOrEqual(101);

    app.clickPlay(); // stop: the server books 80s, the device counted 100s
    await waitFor(() => !app.isRunning() && app.playReady());
    // The dashboard shows the server's figure, so this does too.
    await waitFor(() => app.timerSeconds() === 80);
    expect(app.todayTotalSeconds()).toBe(80);
    const stoppedAt = app.timerSeconds();

    // Stopped: the clock no longer moves it.
    app.advanceClock(30_000);
    await letPollsRun(app);
    expect(app.timerSeconds()).toBe(stoppedAt);

    app.clickPlay(); // start again
    await waitFor(() => app.isRunning() && app.playReady());
    expect(app.timerSeconds()).toBe(stoppedAt);

    app.advanceClock(10_000);
    await letPollsRun(app);
    expect(app.timerSeconds()).toBeGreaterThanOrEqual(stoppedAt + 10);
    expect(app.timerSeconds()).toBeLessThanOrEqual(stoppedAt + 11);
    app.close();
  });

  it('does not count time spent stopped once the timer starts again', async () => {
    // Long poll: no status poll lands between stop and start to hide a stale baseline.
    const app = launch({ failingProjectLoads: 0, pollMs: 60_000 });
    await startTimer(app);
    app.advanceClock(100_000);
    app.clickPlay(); // stop
    await waitFor(() => !app.isRunning() && app.playReady());
    const stoppedAt = app.timerSeconds();

    app.advanceClock(30_000);
    app.clickPlay(); // start again
    await waitFor(() => app.isRunning() && app.playReady());

    expect(app.timerSeconds()).toBe(stoppedAt);
    app.close();
  });

  it("re-reads the day's time from the server when the window is reopened", async () => {
    const app = launch({ failingProjectLoads: 0, serverShortfallSeconds: 20 });
    await startTimer(app);
    app.advanceClock(100_000);
    app.clickPlay(); // stop: the server books 80s, the device counted 100s
    await waitFor(() => !app.isRunning() && app.playReady());
    await letPollsRun(app);

    app.reopen();
    await letPollsRun(app);

    expect(app.timerSeconds()).toBe(80);
    app.close();
  });
});

describe('renderer close prompt', () => {
  it('asks before closing while signed in', async () => {
    const app = launch({ failingProjectLoads: 0 });
    await waitFor(() => app.visibleView() === 'status-view');
    app.requestClose();

    expect(app.closePromptVisible()).toBe(true);
    app.close();
  });

  it('still asks after signing out', async () => {
    const app = launch({ failingProjectLoads: 0 });
    await waitFor(() => app.visibleView() === 'status-view');
    app.clickLogout();
    await waitFor(() => app.visibleView() === 'login-view');
    app.requestClose();

    expect(app.closePromptVisible()).toBe(true);
    app.close();
  });
});

describe('renderer takes the tray menu', () => {
  const OTHER = { ...PROJECT, id: 'p2', name: 'Project Two' };

  // Clicking the running Project's row pauses it; a menu item that reads
  // as "track this" must not.
  it.each([
    ['the play button', (app: ReturnType<typeof launch>) => app.clickPlay()],
    ['the tray menu', (app: ReturnType<typeof launch>) => app.trayToggleTimer()],
  ])('confirms a start and a stop made from %s', async (_label, toggle) => {
    const app = launch({ failingProjectLoads: 0 });
    await waitForSetup(app);

    toggle(app);
    await waitFor(() => app.isRunning() && app.playReady());
    toggle(app);
    await waitFor(() => !app.isRunning() && app.playReady());

    expect(app.calls.timerNotices).toEqual([
      'Started timer for Project One',
      'Stopped timer for Project One',
    ]);
    app.close();
  });

  it('starts from the tray without raising the window, and says so', async () => {
    const app = launch({ failingProjectLoads: 0 });
    await waitForSetup(app);
    const raisedBefore = app.calls.shows;

    app.trayToggleTimer();
    await waitFor(() => app.isRunning() && app.playReady());

    expect(app.calls.timerNotices).toEqual(['Started timer for Project One']);
    // The point of the tray item: it does not drag the window back.
    expect(app.calls.shows).toBe(raisedBefore);
    app.close();
  });

  it('stops from the tray the same way, naming what it stopped', async () => {
    const app = launch({ failingProjectLoads: 0 });
    await startTimer(app);
    const raisedBefore = app.calls.shows;

    app.trayToggleTimer();
    await waitFor(() => !app.isRunning() && app.playReady());

    // The play button that started it said so too; this is the last word.
    expect(app.calls.timerNotices.at(-1)).toBe('Stopped timer for Project One');
    expect(app.calls.shows).toBe(raisedBefore);
    app.close();
  });

  // On an unreliable connection the warning came back every time the
  // connection dropped, and each time it took over the screen. It is shown
  // in the window; anything beyond that goes through main's surfacing rules.
  it('shows the upload warning in the window without bringing it forward', async () => {
    const app = launch({ failingProjectLoads: 0 });
    await waitForSetup(app);
    const raisedBefore = app.calls.shows;

    app.syncBacklog('12 records are waiting to upload.');

    expect(app.syncBacklogBannerText()).toBe('12 records are waiting to upload.');
    expect(app.calls.shows).toBe(raisedBefore);
    app.close();
  });

  it('names no Project where the organisation has none', async () => {
    const app = launch({ failingProjectLoads: 0, projectsEnabled: false });
    await waitFor(() => app.calls.status > 0 && app.playReady());

    app.trayToggleTimer();
    await waitFor(() => app.isRunning() && app.playReady());

    expect(app.calls.timerNotices).toEqual(['Started timer']);
    app.close();
  });

  it('claims nothing and asks for attention when the tray start is refused', async () => {
    const app = launch({ failingProjectLoads: 0 });
    await waitForSetup(app);
    const raisedBefore = app.calls.shows;
    app.server.refuseStarts = true;

    app.trayToggleTimer();
    await waitFor(() => app.trackingError() !== null);

    expect(app.calls.timerNotices).toEqual([]);
    // A refusal in a window nobody can see is a refusal nobody reads — but
    // someone busy elsewhere gets a notification, not their screen taken.
    expect(app.calls.shows).toBe(raisedBefore);
    expect(app.calls.surfaces.at(-1)?.body).toBe(app.trackingError());
    expect(app.isRunning()).toBe(false);
    app.close();
  });

  it('keeps tracking when the running Project is picked from the tray', async () => {
    const app = launch({ failingProjectLoads: 0, projects: [PROJECT, OTHER] });
    await startTimer(app);

    app.trayTrackProject(PROJECT.id);
    await settle(FAST_POLL_MS * 2);

    expect(app.calls.pause).toBe(0);
    expect(app.isRunning()).toBe(true);
    app.close();
  });

  it('switches to another Project picked from the tray', async () => {
    const app = launch({ failingProjectLoads: 0, projects: [PROJECT, OTHER] });
    await startTimer(app);

    app.trayTrackProject(OTHER.id);
    await waitFor(() => app.calls.switchedTo.length > 0);

    expect(app.calls.switchedTo).toEqual([OTHER.id]);
    app.close();
  });

  it('starts on a Project picked from the tray while stopped', async () => {
    const app = launch({ failingProjectLoads: 0, projects: [PROJECT, OTHER] });
    await waitForSetup(app);

    app.trayTrackProject(OTHER.id);
    await waitFor(() => app.isRunning());

    expect(app.calls.startedWith).toEqual([OTHER.id]);
    app.close();
  });

  it('ignores a Project the list no longer has', async () => {
    const app = launch({ failingProjectLoads: 0 });
    await waitForSetup(app);

    app.trayTrackProject('archived');
    await settle(FAST_POLL_MS * 2);

    expect(app.calls.start).toBe(0);
    app.close();
  });

  it('lands on the login view after signing out from the tray', async () => {
    const app = launch({ failingProjectLoads: 0 });
    await waitForSetup(app);

    app.traySignOut();
    await waitFor(() => app.visibleView() === 'login-view');

    expect(app.visibleView()).toBe('login-view');
    app.close();
  });
});

describe('renderer with Projects turned off', () => {
  /** There is no list to wait on, so setup is the first status poll answering. */
  async function waitForSetupWithoutProjects(app: ReturnType<typeof launch>): Promise<void> {
    await waitFor(() => app.calls.status > 0 && app.playReady());
  }

  it('hides the project list, search and task picker', async () => {
    const app = launch({ failingProjectLoads: 0, projectsEnabled: false });
    await waitForSetupWithoutProjects(app);

    expect(app.projectSectionsHidden()).toBe(true);
    expect(app.taskTriggerHidden()).toBe(true);
    expect(app.calls.listProjects).toBe(0);
    app.close();
  });

  it('starts a timer with no project when play is pressed', async () => {
    const app = launch({ failingProjectLoads: 0, projectsEnabled: false });
    await waitForSetupWithoutProjects(app);
    app.clickPlay();
    await waitFor(() => app.isRunning() && app.playReady());

    expect(app.calls.startedWith).toEqual([null]);
    expect(app.isRunning()).toBe(true);
    expect(app.trackingError()).toBeNull();
    app.close();
  });

  it('still shows the list and starts on a project when they are on', async () => {
    const app = launch({ failingProjectLoads: 0 });
    await startTimer(app);

    expect(app.projectSectionsHidden()).toBe(false);
    expect(app.calls.startedWith).toEqual([PROJECT.id]);
    app.close();
  });

  it('names a timer that still carries an old project "Tracking time", never its id', async () => {
    const app = launch({
      failingProjectLoads: 0,
      projectsEnabled: false,
      runningElsewhere: true,
    });
    await waitFor(() => app.isRunning() && !!app.trackingName());

    expect(app.trackingName()).toBe('Tracking time');
    app.close();
  });
});

const MINUTE_MS = 60_000;
/** Whole seconds — the renderer works in them, so a test should too. */
const secondsOf = (iso: string | undefined) => Math.round(Date.parse(iso ?? '') / 1000);

/**
 * The ticket: tracking stopped before the idle timeout was reached. Before
 * it, nothing may happen at all; at it, tracking stops where input stopped
 * and waits for Keep or Discard.
 */
describe('renderer idle timeout', () => {
  const flag20 = { handling: 'flag' as const, thresholdMinutes: 20 };

  it('keeps tracking when the person comes back before the timeout', async () => {
    const app = launch({ failingProjectLoads: 0, idlePolicy: flag20 });
    await startTimer(app);

    app.setIdleSeconds(19 * 60);
    await settle(FAST_POLL_MS * 4);
    app.setIdleSeconds(2);
    await settle(FAST_POLL_MS * 4);

    expect(app.calls.stoppedAt).toEqual([]);
    expect(app.idlePromptVisible()).toBe(false);
    expect(app.isRunning()).toBe(true);
    app.close();
  });

  it.each([5, 20])(
    'with a %i min timeout, stops where input stopped and asks only once it is reached',
    async (thresholdMinutes) => {
      const app = launch({
        failingProjectLoads: 0,
        idlePolicy: { handling: 'flag', thresholdMinutes },
        startedMinutesAgo: 60,
      });
      await startTimer(app);

      app.setIdleSeconds(thresholdMinutes * 60 - 30);
      await settle(FAST_POLL_MS * 4);
      expect(app.idlePromptVisible()).toBe(false);

      app.setIdleSeconds(thresholdMinutes * 60);
      await waitFor(() => app.idlePromptVisible());

      expect(app.isRunning()).toBe(false);
      expect(app.calls.stoppedAt).toHaveLength(1);
      const expectedStop = Math.round(Date.now() / 1000) - thresholdMinutes * 60;
      expect(Math.abs(secondsOf(app.calls.stoppedAt[0]) - expectedStop)).toBeLessThanOrEqual(2);
      expect(app.heldIdle()?.reason).toBe('timeout');
      app.close();
    },
  );

  it('Keep starts again from where input stopped, so the idle time counts once', async () => {
    const app = launch({ failingProjectLoads: 0, idlePolicy: flag20 });
    await startTimer(app);
    app.setIdleSeconds(20 * 60);
    await waitFor(() => app.idlePromptVisible());

    app.clickKeepIdle();
    await waitForIdleRestart(app);

    expect(app.calls.startedAt.at(-1)).toBe(app.calls.stoppedAt[0]);
    expect(app.idlePromptVisible()).toBe(false);
    expect(app.heldIdle()).toBeNull();
    app.close();
  });

  it('Discard starts again from when the person came back, keeping the work done before answering', async () => {
    const app = launch({ failingProjectLoads: 0, idlePolicy: flag20, startedMinutesAgo: 60 });
    await startTimer(app);
    app.setIdleSeconds(25 * 60);
    await waitFor(() => app.idlePromptVisible());

    // Back at the keyboard 10 seconds ago, then a minute before answering.
    app.setIdleSeconds(10);
    await waitFor(() => app.heldIdle()?.returnedAt !== null);
    const returnedAt = app.heldIdle()!.returnedAt!;
    app.advanceClock(MINUTE_MS);
    app.clickDiscardIdle();
    await waitForIdleRestart(app);

    expect(app.calls.startedAt.at(-1)).toBe(returnedAt);
    expect(secondsOf(returnedAt) - secondsOf(app.calls.stoppedAt[0])).toBeGreaterThanOrEqual(25 * 60 - 12);
    app.close();
  });

  it('asks Keep or Discard without taking over the screen', async () => {
    const app = launch({ failingProjectLoads: 0, idlePolicy: flag20 });
    await startTimer(app);
    const raisedBefore = app.calls.shows;

    app.setIdleSeconds(20 * 60);
    await waitFor(() => app.idlePromptVisible());

    // Waits in the window; main turns this into a notification for someone
    // already back at work elsewhere, and a raise only for someone away.
    expect(app.calls.shows).toBe(raisedBefore);
    expect(app.calls.surfaces.at(-1)?.title).toBe('Were you working?');
    app.close();
  });

  it('keeps the question open when the restart is refused, so the idle time is not lost', async () => {
    const app = launch({ failingProjectLoads: 0, idlePolicy: flag20 });
    await startTimer(app);
    app.setIdleSeconds(20 * 60);
    await waitFor(() => app.idlePromptVisible());

    app.server.refuseStarts = true;
    app.clickKeepIdle();
    await waitFor(() => app.idleError() !== null);

    expect(app.idlePromptVisible()).toBe(true);
    expect(app.heldIdle()).not.toBeNull();
    // Inside the question, not over it and not behind it: the red line
    // above the timer sits under the question's own layer, so a refusal
    // sent there leaves Keep looking like a dead button.
    expect(app.idleError()).toContain('daily limit');
    expect(app.trackingError()).toBeNull();

    app.server.refuseStarts = false;
    // Answering is itself input, so the machine is no longer idle — without
    // this the restart is met by the stretch that is still 20 minutes long
    // and the question comes straight back.
    app.setIdleSeconds(0);
    app.clickDiscardIdle();
    await waitForIdleRestart(app);
    expect(app.heldIdle()).toBeNull();
    expect(app.idlePromptVisible()).toBe(false);
    app.close();
  });

  it('keeps them on the clock when the restart was queued offline', async () => {
    const app = launch({
      failingProjectLoads: 0,
      idlePolicy: flag20,
      pollMs: 60_000,
      idlePollMs: FAST_POLL_MS,
    });
    await startTimer(app);
    app.advanceClock(40 * MINUTE_MS);
    app.setIdleSeconds(20 * 60);
    await waitFor(() => app.idlePromptVisible());

    // No connection: the start is queued, and anything `status` says is the
    // cache's projection of a figure that belongs to the entry just ended.
    app.server.queueStarts = true;
    app.server.workedSecondsOverride = 0;
    app.clickKeepIdle();
    await waitForIdleRestart(app);

    // Still the full forty minutes: the stale figure must not be allowed
    // to overwrite one this device can work out exactly.
    expect(app.timerSeconds()).toBeGreaterThanOrEqual(40 * 60 - 2);
    app.close();
  });

  it('leaves the discarded minutes off it, on the same instant', async () => {
    const app = launch({
      failingProjectLoads: 0,
      idlePolicy: flag20,
      pollMs: 60_000,
      idlePollMs: FAST_POLL_MS,
    });
    await startTimer(app);
    app.advanceClock(40 * MINUTE_MS);
    app.setIdleSeconds(20 * 60);
    await waitFor(() => app.idlePromptVisible());
    // Back at the keyboard ten seconds ago.
    app.setIdleSeconds(10);
    await waitFor(() => app.heldIdle()?.returnedAt !== null);

    app.clickDiscardIdle();
    await waitForIdleRestart(app);

    // The twenty minutes worked before going idle, and nothing for the
    // twenty spent away — the mirror of Keep, on the same code path.
    expect(app.timerSeconds()).toBeGreaterThanOrEqual(20 * 60);
    expect(app.timerSeconds()).toBeLessThanOrEqual(20 * 60 + 30);
    app.close();
  });

  it('puts the kept minutes on the clock, not only on the server', async () => {
    // Long poll: nothing lands to re-seed the clock from the server, so
    // what the person sees is what the restart itself left behind.
    const app = launch({
      failingProjectLoads: 0,
      idlePolicy: flag20,
      pollMs: 60_000,
      idlePollMs: FAST_POLL_MS,
    });
    await startTimer(app);
    app.advanceClock(40 * MINUTE_MS);
    app.setIdleSeconds(20 * 60);
    await waitFor(() => app.idlePromptVisible());

    app.clickKeepIdle();
    await waitForIdleRestart(app);

    // Forty minutes tracked, twenty of them idle and kept: all of it still
    // on the clock. It used to count the new entry from "now", so the
    // twenty minutes Keep was pressed to keep vanished off the display.
    expect(app.timerSeconds()).toBeGreaterThanOrEqual(40 * 60 - 2);
    expect(app.timerSeconds()).toBeLessThanOrEqual(40 * 60 + 2);
    app.close();
  });

  it('says a refused answer inside the question rather than in a dialog over it', async () => {
    const app = launch({ failingProjectLoads: 0, idlePolicy: flag20 });
    await startTimer(app);
    app.setIdleSeconds(20 * 60);
    await waitFor(() => app.idlePromptVisible());

    app.server.refuseStarts = true;
    app.server.refuseStartStatus = 403;
    app.clickKeepIdle();
    await waitFor(() => app.idleError() !== null);

    expect(app.limitDialogVisible()).toBe(false);
    expect(app.idlePromptVisible()).toBe(true);
    expect(app.heldIdle()).not.toBeNull();
    app.close();
  });

  it('a held stretch survives a relaunch: the prompt comes back', async () => {
    const idleStartedAt = new Date(Date.now() - 30 * MINUTE_MS).toISOString();
    const app = launch({
      failingProjectLoads: 0,
      idlePolicy: flag20,
      storedHold: { projectId: PROJECT.id, taskId: null, idleStartedAt, returnedAt: null, reason: 'timeout' },
    });
    await waitFor(() => app.idlePromptVisible());

    expect(app.calls.start).toBe(0);
    expect(app.heldIdle()?.returnedAt).not.toBeNull();
    app.close();
  });
});

/**
 * The bug as reported: the not-tracking reminder landed on top of the open
 * idle question, and the time the question was holding was gone afterwards.
 */
describe('renderer asks one question at a time', () => {
  const flag20 = { handling: 'flag' as const, thresholdMinutes: 20 };

  it('drops the not-tracking reminder while the idle question is open', async () => {
    const app = launch({ failingProjectLoads: 0, idlePolicy: flag20 });
    await startTimer(app);
    app.setIdleSeconds(20 * 60);
    await waitFor(() => app.idlePromptVisible());

    app.remind('You have not tracked time in 10 minutes.');
    await settle(FAST_POLL_MS);

    expect(app.reminderVisible()).toBe(false);
    expect(app.idlePromptVisible()).toBe(true);
    app.close();
  });

  it.each([
    ['the tray menu\'s Start timer', (app: ReturnType<typeof launch>) => app.trayToggleTimer()],
    ['a Project picked from the tray', (app: ReturnType<typeof launch>) => app.trayTrackProject(PROJECT.id)],
    ['the play button', (app: ReturnType<typeof launch>) => app.clickPlay()],
  ])('takes the reminder down when tracking starts from %s', async (_label, start) => {
    const app = launch({ failingProjectLoads: 0 });
    await waitForSetup(app);
    app.remind('You have not tracked time in 10 minutes.');
    expect(app.reminderVisible()).toBe(true);

    start(app);
    await waitFor(() => app.isRunning() && app.playReady());

    // It used to come down only for its own two buttons, so starting from
    // the tray left it over the window — and over the idle question when
    // that arrived underneath it.
    expect(app.reminderVisible()).toBe(false);
    app.close();
  });

  it('takes it down when the idle question needs the screen', async () => {
    const app = launch({ failingProjectLoads: 0, idlePolicy: flag20 });
    await startTimer(app);
    // Up before the question: a nudge that was already on screen when the
    // timeout landed must not be left on top of it.
    app.remind('You have not tracked time in 10 minutes.');
    app.setIdleSeconds(20 * 60);
    await waitFor(() => app.idlePromptVisible());

    expect(app.reminderVisible()).toBe(false);
    app.close();
  });

  it('nudges again as usual once the question is answered', async () => {
    const app = launch({ failingProjectLoads: 0, idlePolicy: flag20 });
    await startTimer(app);
    app.setIdleSeconds(20 * 60);
    await waitFor(() => app.idlePromptVisible());
    app.clickDiscardIdle();
    await waitForIdleRestart(app);

    app.remind('You have not tracked time in 10 minutes.');

    expect(app.reminderVisible()).toBe(true);
    app.close();
  });

  it('keeps the hold stored for as long as the question is on screen', async () => {
    const app = launch({ failingProjectLoads: 0, idlePolicy: flag20 });
    await startTimer(app);
    app.setIdleSeconds(20 * 60);
    await waitFor(() => app.idlePromptVisible());

    // The refused restart re-asks; main's copy went in the meantime, as a
    // status poll landing mid-restart used to clear it. A question with no
    // hold behind it is what let the reminder through on top of it.
    app.server.refuseStarts = true;
    app.dropHold();
    app.clickKeepIdle();
    await waitFor(() => app.trackingError() !== null);

    expect(app.idlePromptVisible()).toBe(true);
    expect(app.heldIdle()).not.toBeNull();
    app.close();
  });

  it('says so when a timer started elsewhere leaves the idle time uncounted', async () => {
    const app = launch({ failingProjectLoads: 0, idlePolicy: flag20, startedMinutesAgo: 60 });
    await startTimer(app);
    app.setIdleSeconds(25 * 60);
    await waitFor(() => app.idlePromptVisible());
    // Back at the keyboard — whoever starts a timer is.
    app.setIdleSeconds(2);
    await waitFor(() => app.heldIdle()?.returnedAt !== null);

    // Started from the tray while the question sits unanswered: the idle
    // stretch cannot be kept now, so the person is told it was not.
    app.trayTrackProject(PROJECT.id);
    await waitFor(() => !app.idlePromptVisible());

    expect(app.idleNotice()).toContain('not counted');
    expect(app.idleNotice()).toMatch(/2[45] min idle/);
    expect(app.heldIdle()).toBeNull();
    app.close();
  });

  it('says nothing of the sort when the timer that turned up covers the idle time', async () => {
    const app = launch({ failingProjectLoads: 0, idlePolicy: flag20 });
    await startTimer(app);
    app.setIdleSeconds(25 * 60);
    await waitFor(() => app.idlePromptVisible());
    const idleStartedAt = app.heldIdle()!.idleStartedAt;
    app.setIdleSeconds(2);
    await waitFor(() => app.heldIdle()?.returnedAt !== null);

    // An entry reaching back over the held stretch — a backdated start
    // from the web, or an answer whose reply was lost coming back. The
    // time is inside it, so nothing went uncounted.
    app.startElsewhereAt(idleStartedAt);
    await waitFor(() => !app.idlePromptVisible());

    expect(app.idleNotice()).toBeNull();
    expect(app.heldIdle()).toBeNull();
    app.close();
  });

  it('says nothing of the sort when Keep itself is what started the timer', async () => {
    const app = launch({ failingProjectLoads: 0, idlePolicy: flag20 });
    await startTimer(app);
    app.setIdleSeconds(20 * 60);
    await waitFor(() => app.idlePromptVisible());

    app.clickKeepIdle();
    await waitForIdleRestart(app);

    expect(app.idleNotice()).toBeNull();
    app.close();
  });
});

/** The bug as reported: GNOME suspends a laptop after 15 min on battery, inside a 20 min timeout. */
describe('renderer after the machine sleeps', () => {
  const flag20 = { handling: 'flag' as const, thresholdMinutes: 20 };
  const sleptAt = (minutesAgo: number) => new Date(Date.now() - minutesAgo * MINUTE_MS).toISOString();

  it('picks tracking up from where input stopped when woken inside the timeout', async () => {
    const app = launch({ failingProjectLoads: 0, idlePolicy: flag20 });
    await startTimer(app);
    const idleStartedAt = sleptAt(17);
    app.holdForSleep({ projectId: PROJECT.id, taskId: null, idleStartedAt, returnedAt: null, reason: 'sleep' });

    app.wake();
    await waitForIdleRestart(app);

    expect(app.calls.startedAt.at(-1)).toBe(idleStartedAt);
    expect(app.idlePromptVisible()).toBe(false);
    expect(app.heldIdle()).toBeNull();
    app.close();
  });

  it('asks when woken past the timeout, saying the computer was asleep', async () => {
    const app = launch({ failingProjectLoads: 0, idlePolicy: flag20 });
    await startTimer(app);
    const idleStartedAt = sleptAt(90);
    app.holdForSleep({ projectId: PROJECT.id, taskId: null, idleStartedAt, returnedAt: null, reason: 'sleep' });

    app.wake();
    await waitFor(() => app.idlePromptVisible());

    expect(app.isRunning()).toBe(false);
    expect(app.idleMessage()).toContain('asleep');
    app.clickKeepIdle();
    await waitForIdleRestart(app);
    expect(app.calls.startedAt.at(-1)).toBe(idleStartedAt);
    app.close();
  });

  it('asks after a wake the status read could not survive', async () => {
    const app = launch({ failingProjectLoads: 0, idlePolicy: flag20 });
    await startTimer(app);
    app.holdForSleep({
      projectId: PROJECT.id,
      taskId: null,
      idleStartedAt: sleptAt(90),
      returnedAt: null,
      reason: 'sleep',
    });

    // Woken somewhere with no usable network: the read that normally runs
    // first throws, and the question used to go with it.
    app.server.statusThrows = true;
    app.wake();
    await waitFor(() => app.idlePromptVisible());

    expect(app.idlePromptVisible()).toBe(true);
    expect(app.heldIdle()).not.toBeNull();
    app.close();
  });

  it('asks when the window comes back, for a wake the OS never reported', async () => {
    const app = launch({ failingProjectLoads: 0, idlePolicy: flag20 });
    await startTimer(app);
    app.holdForSleep({
      projectId: PROJECT.id,
      taskId: null,
      idleStartedAt: sleptAt(90),
      returnedAt: null,
      reason: 'sleep',
    });

    // No `wake()` at all — just the person opening the window again.
    app.reopen();
    await waitFor(() => app.idlePromptVisible());

    expect(app.idlePromptVisible()).toBe(true);
    app.close();
  });

  it('settles a sleep hold found at launch the same way', async () => {
    const idleStartedAt = sleptAt(3);
    const app = launch({
      failingProjectLoads: 0,
      idlePolicy: flag20,
      storedHold: {
        projectId: PROJECT.id,
        taskId: null,
        idleStartedAt,
        returnedAt: new Date().toISOString(),
        reason: 'sleep',
      },
    });
    await waitForIdleRestart(app);

    expect(app.calls.startedAt).toEqual([idleStartedAt]);
    app.close();
  });

  it('leaves a timer started elsewhere alone and drops the stale hold', async () => {
    const app = launch({
      failingProjectLoads: 0,
      idlePolicy: flag20,
      runningElsewhere: true,
      storedHold: { projectId: PROJECT.id, taskId: null, idleStartedAt: sleptAt(3), returnedAt: null, reason: 'sleep' },
    });
    await waitForSetup(app);
    await waitFor(() => app.heldIdle() === null);

    expect(app.calls.start).toBe(0);
    app.close();
  });
});

/**
 * Auto-subtract stops the timer with nobody watching — after a long sleep
 * the person is often still on the lock screen. A notice that vanished
 * after eight seconds, in a window that might be in the tray, was a
 * stopped timer with no explanation.
 */
// The reporter's screenshot: "You're not tracking time", ten minutes after
// a stop they never made, and nothing to say why. The reminder now leads
// with the reason, and after an idle stop offers to take it back.
describe('the not-tracking reminder after a stop Hi Day made', () => {
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * MINUTE_MS).toISOString();

  it('says why the timer stopped, before anything else', async () => {
    const app = launch({ failingProjectLoads: 0 });
    await waitForSetup(app);

    app.remindAfterStop({ reason: 'idle', at: minutesAgo(11), idleMinutes: 1, projectId: PROJECT.id, taskId: null });
    await waitFor(() => app.reminderVisible());

    expect(app.reminderText()).toMatch(
      /^Your timer stopped at .+ after 1 minute with no mouse or keyboard activity\./,
    );
    app.close();
  });

  it('offers "I was working, keep that time" after an idle stop', async () => {
    const app = launch({ failingProjectLoads: 0 });
    await waitForSetup(app);

    app.remindAfterStop({ reason: 'idle', at: minutesAgo(11), idleMinutes: 1, projectId: PROJECT.id, taskId: null });
    await waitFor(() => app.reminderVisible());

    expect(app.reminderKeepOffered()).toBe(true);
    app.close();
  });

  it('keeps the time from where it stopped, with the gap flagged as idle', async () => {
    const app = launch({ failingProjectLoads: 0 });
    await waitForSetup(app);
    const stoppedAt = minutesAgo(11);

    app.remindAfterStop({ reason: 'idle', at: stoppedAt, idleMinutes: 1, projectId: PROJECT.id, taskId: null });
    await waitFor(() => app.reminderVisible());
    app.clickReminderKeep();
    await waitFor(() => app.isRunning());
    // The click goes on to refresh the totals; closing under it would
    // leave that work running against a torn-down window.
    await settle(FAST_POLL_MS * 2);

    expect(app.calls.startedAt.at(-1)).toBe(stoppedAt);
    expect(app.calls.startedWith.at(-1)).toBe(PROJECT.id);
    // Flagged: the whole gap goes to admins as idle time kept.
    expect(app.calls.startedIdleSeconds.at(-1)).toBeGreaterThanOrEqual(11 * 60 - 5);
    expect(app.calls.startedIdleSeconds.at(-1)).toBeLessThanOrEqual(11 * 60 + 5);
    expect(app.reminderVisible()).toBe(false);
    app.close();
  });

  it('offers only Start timer after a stop that was a rule, not idleness', async () => {
    const app = launch({ failingProjectLoads: 0 });
    await waitForSetup(app);

    app.remindAfterStop({ reason: 'daily_limit', at: minutesAgo(11), projectId: PROJECT.id, taskId: null });
    await waitFor(() => app.reminderVisible());

    expect(app.reminderText()).toMatch(/^Your timer stopped at .+ when you reached your daily work-time limit\./);
    expect(app.reminderKeepOffered()).toBe(false);
    app.close();
  });

  it('says nothing about a stop when the person stopped it themselves', async () => {
    const app = launch({ failingProjectLoads: 0 });
    await waitForSetup(app);

    app.remind('You have not tracked time in 10 minutes.');
    await waitFor(() => app.reminderVisible());

    expect(app.reminderText()).not.toContain('Your timer stopped');
    expect(app.reminderKeepOffered()).toBe(false);
    app.close();
  });
});

describe('the notice that auto-subtract stopped the timer', () => {
  const autoSubtract20 = { handling: 'auto_subtract' as const, thresholdMinutes: 20 };
  const sleptAt = (minutesAgo: number) => new Date(Date.now() - minutesAgo * MINUTE_MS).toISOString();

  it('stays up after a long sleep, and asks for attention', async () => {
    const app = launch({ failingProjectLoads: 0, idlePolicy: autoSubtract20 });
    await startTimer(app);
    app.holdForSleep({ projectId: PROJECT.id, taskId: null, idleStartedAt: sleptAt(45), returnedAt: null, reason: 'sleep' });
    const raisedBefore = app.calls.shows;

    app.wake();
    await waitFor(() => app.stoppedNotice() !== null);

    expect(app.stoppedNotice()).toMatch(/Timer stopped after 4[56] min away; the idle time was not counted\./);
    expect(app.calls.shows).toBe(raisedBefore);
    expect(app.calls.surfaces.at(-1)?.title).toBe('Timer stopped');
    expect(app.idleNotice()).toBeNull();
    app.close();
  });

  it('stays up after auto-subtract while awake too', async () => {
    const app = launch({ failingProjectLoads: 0, idlePolicy: autoSubtract20 });
    await startTimer(app);

    app.setIdleSeconds(25 * 60);
    await waitFor(() => app.stoppedNotice() !== null);

    expect(app.stoppedNotice()).toContain('Timer stopped automatically after 25 min idle');
    expect(app.isRunning()).toBe(false);
    app.close();
  });

  it('goes when dismissed', async () => {
    const app = launch({ failingProjectLoads: 0, idlePolicy: autoSubtract20 });
    await startTimer(app);
    app.setIdleSeconds(25 * 60);
    await waitFor(() => app.stoppedNotice() !== null);

    app.clickDismissStoppedNotice();

    expect(app.stoppedNotice()).toBeNull();
    app.close();
  });

  it('goes once the timer is running again', async () => {
    const app = launch({ failingProjectLoads: 0, idlePolicy: autoSubtract20 });
    await startTimer(app);
    app.setIdleSeconds(25 * 60);
    await waitFor(() => app.stoppedNotice() !== null);
    app.setIdleSeconds(1);

    app.clickPlay();
    await waitFor(() => app.isRunning());

    expect(app.stoppedNotice()).toBeNull();
    app.close();
  });
});

// Every stop Hi Day makes without the person pressing Stop says why, in
// plain words. These used to be silent: the timer just read 00:00.
describe('saying why Hi Day stopped the timer itself', () => {
  it('says the computer went to sleep when idle handling is off, rather than asking about idle time', async () => {
    const app = launch({
      failingProjectLoads: 0,
      idlePolicy: { handling: 'off', thresholdMinutes: 20 },
    });
    await startTimer(app);
    const startsBefore = app.calls.start;
    app.holdForSleep({
      projectId: PROJECT.id,
      taskId: null,
      idleStartedAt: new Date(Date.now() - 10 * MINUTE_MS).toISOString(),
      returnedAt: null,
      reason: 'sleep',
    });

    app.wake();
    await waitFor(() => app.stoppedNotice() !== null);

    expect(app.stoppedNotice()).toMatch(/^Your timer stopped at .+ when the computer went to sleep\.$/);
    expect(app.idlePromptVisible()).toBe(false);
    expect(app.heldIdle()).toBeNull();
    expect(app.calls.start).toBe(startsBefore);
    app.close();
  });

  it('says at launch that Hi Day closed unexpectedly, when it ended the timer after a long gap', async () => {
    const app = launch({
      failingProjectLoads: 0,
      appStopNotice: {
        reason: 'crash',
        at: new Date(Date.now() - 90 * MINUTE_MS).toISOString(),
      },
    });
    await waitFor(() => app.stoppedNotice() !== null);

    expect(app.stoppedNotice()).toMatch(
      /^Your timer stopped at .+ when Hi Day closed unexpectedly\.$/,
    );
    app.close();
  });

  it('says the computer went to sleep when main stopped the timer with no idle policy to go by', async () => {
    // No policy cached yet, so main ends the entry as the machine sleeps
    // and keeps no hold: waking has nothing to settle, only this to say.
    const app = launch({ failingProjectLoads: 0 });
    await startTimer(app);

    app.appStopped({ reason: 'sleep', at: new Date(Date.now() - 10 * MINUTE_MS).toISOString() });
    await waitFor(() => app.stoppedNotice() !== null);

    expect(app.stoppedNotice()).toMatch(/^Your timer stopped at .+ when the computer went to sleep\.$/);
    app.close();
  });

  it('says at launch that the computer shut down with the timer running', async () => {
    const app = launch({
      failingProjectLoads: 0,
      appStopNotice: {
        reason: 'shutdown',
        at: new Date(Date.now() - 30 * MINUTE_MS).toISOString(),
      },
    });
    await waitFor(() => app.stoppedNotice() !== null);

    expect(app.stoppedNotice()).toMatch(
      /^Your timer stopped at .+ when the computer shut down or restarted\.$/,
    );
    app.close();
  });

  it('says it once when the reminder that follows gives the same reason', async () => {
    const at = new Date(Date.now() - 30 * MINUTE_MS).toISOString();
    const app = launch({ failingProjectLoads: 0, appStopNotice: { reason: 'shutdown', at } });
    await waitFor(() => app.stoppedNotice() !== null);

    app.remindAfterStop({ reason: 'shutdown', at, projectId: PROJECT.id, taskId: null });
    await waitFor(() => app.reminderVisible());

    expect(app.reminderText()).toMatch(/^Your timer stopped at .+ when the computer shut down or restarted\./);
    expect(app.stoppedNotice()).toBeNull();
    app.close();
  });

  it('keeps the stopped notice under a reminder that gives no reason', async () => {
    const at = new Date(Date.now() - 30 * MINUTE_MS).toISOString();
    const app = launch({ failingProjectLoads: 0, appStopNotice: { reason: 'shutdown', at } });
    await waitFor(() => app.stoppedNotice() !== null);

    app.remind('You have not tracked time in 10 minutes.');
    await waitFor(() => app.reminderVisible());

    expect(app.stoppedNotice()).toMatch(/when the computer shut down or restarted\.$/);
    app.close();
  });
});

/**
 * The silent Wayland screenshot grant is kept per screen setup, so closing
 * the lid on a monitor can leave the new setup without one. The banner
 * offering it used to wait for the next status poll — up to 15 s — and
 * stayed up after the lid opened again.
 */
describe('the screen access banner when the screens change', () => {
  it('follows the screens at once, not at the next poll', async () => {
    const app = launch({ failingProjectLoads: 0, waylandScreenshots: true, pollMs: 60_000 });
    await waitForSetup(app);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(app.screenAccessBannerVisible()).toBe(false);

    // Lid closed on a monitor never granted. Nothing else asks again before
    // the next poll, a minute away here.
    app.setScreenAccessGranted(false);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(app.screenAccessBannerVisible()).toBe(false);

    app.screensChanged();
    await waitFor(() => app.screenAccessBannerVisible(), 500);
    expect(app.screenAccessBannerVisible()).toBe(true);

    // Lid open again: that setup was granted long ago.
    app.setScreenAccessGranted(true);
    app.screensChanged();
    await waitFor(() => !app.screenAccessBannerVisible(), 500);
    expect(app.screenAccessBannerVisible()).toBe(false);
    app.close();
  });
});

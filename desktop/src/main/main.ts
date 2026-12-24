import { execFile } from "node:child_process";
import { hostname as osHostname, release as osRelease } from "node:os";
import { join, resolve } from "node:path";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  powerMonitor,
  screen,
  shell,
  systemPreferences,
  Tray,
} from "electron";
import type {
  AllowedApps,
  AppUrlTracking,
  CurrentTimer,
  HeartbeatCaptureReport,
  PairingPollResult,
  TimeEntry,
  TrackingResult,
} from "./api-client";
import { ApiClient, isTransportFailure } from "./api-client";
import { resolveApiBaseUrl } from "./api-base-url";
import { ServerUrlSetting } from "./server-url";
import { ActivitySampler, SEGMENT_MS } from "./activity-sampler";
import { InputCounter } from "./input-counter";
import { inputHookBlocker, loadUiohook } from "./input-hook";
import { ActivitySampleUploader } from "./activity-sample-uploader";
import { AppEventUploader } from "./app-event-uploader";
import { AuthStore, recentProjectIds } from "./auth-store";
import { PendingTimerOps } from "./pending-timer-ops";
import { safeStorageSealer } from "./queue-sealer";
import { ServerClock } from "./server-clock";
import { readTimerStatus } from "./timer-status";
import { sessionOwner } from "./session-owner";
import { OfflineCache } from "./offline-cache";
import { keepActionFor, recoveryActionFor } from "./recovered-timer";
import { backlogMessage, shouldWarnAboutBacklog } from "./sync-backlog";

/**
 * Runs a tray or menu action nobody awaits, logging a failure instead of
 * leaving it unhandled — every unhandled rejection relaunches the app (see
 * `createFatalErrorHandler`), and some of these fail routinely:
 * `shell.openExternal` rejects on a Linux desktop with nothing registered
 * to open a link.
 */
function runDetached(label: string, action: () => Promise<unknown>): void {
  action().catch((error: unknown) => console.error(`[${label}] failed:`, error));
}

/** A timer the app came back to find still running after a crash. */
interface RecoveredTimer {
  startedAt: string;
  lastSeenAt: string;
  silentForMs: number;
  /** Set when the gap was Hi Day restarting to install an update, not a crash. */
  reason: "update" | null;
  /** Carried so tracking can be continued on the same work — see `keepActionFor`. */
  projectId: string | null;
  taskId: string | null;
}
import { allowedAppsNotice } from "./allowed-apps-notice";
import { CaptureSettingsGate } from "./capture-settings-gate";
import { CaptureTrustWatch, urlCaptureWanted } from "./capture-trust";
import { getOrCreateDeviceFingerprint } from "./device-identity";
import { recordingIndicatorFor } from "./recording-indicator";
import { registerAppImageSchemeHandler } from "./linux-scheme-handler";
import { hasTrackedFullWorkDay, shouldRemind } from "./tracking-reminder";
import type { ReminderSettings } from "./tracking-reminder";
import { X11WindowTracker } from "./x11-window-tracker";
import { assessAppCapture, describeDisplaySession } from "./app-capture-health";
import { assessUrlCapture } from "./url-capture-health";
import { displayName } from "./resolvers/linux/blind-browsers";
import { readSessionEnvironment } from "./resolvers/linux/support-gate";
import { GnomeIdleMonitor } from "./gnome-idle-monitor";
import { IdleHoldStore, whenInputStopped, type IdleHold } from "./idle-hold-store";
import { isRepeatSignal, sleepHoldOnWake } from "./sleep-hold";
import { TimerLog, type TimerLogFields } from "./timer-log";
import {
  LastStopStore,
  notificationReason,
  recoveredStopReason,
  type StopReason,
} from "./last-stop";
import { GnomeWindowFocusTracker } from "./gnome-window-focus-tracker";
import { OfflineQueue } from "./offline-queue";
import { OfflineQueueStore } from "./offline-queue-store";
import { isWaylandSession, toDevicePlatform } from "./platform";
import type { DesktopDevicePlatform } from "./platform";
import { captureScreenViaPortal } from "./screenshot-portal";
import {
  captureScreenViaScreenCast,
  isSilentScreenCastAvailable,
} from "./screencast-portal";
import { WaylandSilentCapture } from "./wayland-silent-capture";
import {
  ScreenshotEnabledWatcher,
  decideSurface,
  installSurfaceHandler,
  surfaceCopy,
  surfaceWindow,
} from "./window-surfacing";
import {
  DEFAULT_SCREENSHOT_INTERVAL_MS,
  ScreenshotSampler,
} from "./screenshot-sampler";
import { isScreenLocked } from "./screen-lock";
import { currentScreenSetupKey } from "./screen-setup";
import { ScreenshotUploader } from "./screenshot-uploader";
import { TimerStatusGate } from "./timer-status-gate";
import { loadActiveWindowModule, WindowSampler } from "./window-sampler";
import {
  resolveLinuxResolverPath,
  resolveDarwinResolverPath,
  resolveWinResolverPath,
} from "./resolvers/resolver-paths";
import { applyBrowserActivation } from "./resolvers/linux/browser-activation";
import {
  BrowserRestartService,
  type BlindBrowserReport,
} from "./resolvers/linux/browser-restart-service";
import {
  browserRestartPrompt,
  browsersOrphanedBySweep,
} from "./browser-restart-prompt";
import {
  type CloseAction,
  hasWaylandScreenshotGrant,
  markWaylandScreenshotGranted,
  waylandScreenCastToken,
  rememberWaylandScreenCastToken,
  rememberCloseAction,
  cacheReminderSettings,
  cachedWebAppUrl,
  compactAlwaysOnTop,
  rememberWebAppUrl,
  setCompactAlwaysOnTop,
  cachedReminderSettings,
  rememberedCloseAction,
  autoStartTimer as autoStartTimerEnabled,
  setAutoStartTimer,
  lastAutoStartedBoot,
  lastAutoStartedDay,
  rememberAutoStarted,
  lastTimerRunDay,
  rememberTimerRan,
  rememberAppStop as rememberAppStopForRelaunch,
  takeAppStop,
} from "./setup-state";
import { bootIdentity, decideAutoStart, localDay } from "./auto-start";
import { startOfDay } from "./day-boundary";
import type { BrowserRestartPrompt } from "../preload/preload";
import {
  ACCESSIBILITY_COPY,
  INPUT_COUNTS_COPY,
  SETTINGS_DEEP_LINKS,
} from "./resolvers/darwin/permission-copy";
import { InstalledBrowserDetector } from "./resolvers/darwin/installed-browsers";
import type { SettingsPane } from "./resolvers/darwin/permission-copy";
import {
  DebugHarness,
  NullDebugHarness,
  type DebugSink,
} from "./url-capture/debug-harness";
import {
  intervalFromEnv,
  isPackagedBuild,
  offlineSimulated,
  startupWindowDelayMs,
} from "./tuning";
import { resolveWebAppUrl } from "./web-app-url";
import { pinLevel, shouldPin } from "./window-pinning";
import type { WindowMode } from "./window-pinning";
import {
  identifyBrowser,
  loadBrowserRegistry,
  type RegistryPlatform,
} from "./url-capture/browser-registry";
import type { Source } from "./url-capture/protocol";
import type { ResolverSpawnConfig } from "./url-capture/resolver-manager";
import { ResolverOrchestrator } from "./url-capture/resolver-orchestrator";
import { syncWithOlderBackendFallback } from "./url-capture/older-backend-fallback";
import type { SyncResponseBody, UploadFn } from "./url-capture/sync-contract";
import { UrlCaptureService } from "./url-capture/url-capture-service";
import { UrlSessionStore } from "./url-capture/store";

/**
 * All three platforms now have a resolver. Returns null only on a platform
 * with none, so startUrlCapture degrades to timer/idle tracking rather
 * than throwing or spawning nothing usable.
 */
function resolverSpawnConfigForPlatform(): ResolverSpawnConfig | null {
  if (process.platform === "darwin") {
    return {
      command: process.execPath,
      args: [resolveDarwinResolverPath()],
      env: {
        // The darwin resolver is compiled JS, not a native binary, so it runs
        // on Electron's own executable as a plain Node process — no system
        // Node required.
        ELECTRON_RUN_AS_NODE: "1",
        // Which also means it can't read app.isPackaged/resourcesPath itself
        // to locate firefox-ax-helper — see firefox-ax-helper-path.ts.
        RESOLVER_IS_PACKAGED: app.isPackaged ? "1" : "0",
        RESOLVER_RESOURCES_PATH: process.resourcesPath,
      },
    };
  }

  if (process.platform === "win32") {
    return {
      command: resolveWinResolverPath({
        isPackaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
      }),
    };
  }

  if (process.platform === "linux") {
    return {
      command: process.execPath,
      args: [resolveLinuxResolverPath()],
      // Same trick as darwin. No resourcesPath hints needed: this one spawns
      // no child, talking to the accessibility bus directly over D-Bus.
      env: { ELECTRON_RUN_AS_NODE: "1" },
    };
  }

  return null;
}
import type { UpdateCheckResult } from "./update-checker";
import { RELEASES_PAGE_URL, checkForUpdate } from "./update-checker";
import { syncAutoLaunch } from "./auto-launch";
import type { AutoUpdateState } from "./auto-updater";
import {
  checkForUpdatesNow,
  getAutoUpdateState,
  restartToApplyUpdate,
  startAutoUpdater,
  supportsSilentAutoUpdate,
} from "./auto-updater";
import { manualUpdateOutcome, updateDialogFor } from "./update-check-dialog";
import { recentProjectsFor, trayMenuTemplate } from "./tray-menu";
import type { TrayMenuState, TraySession } from "./tray-menu";
import {
  clearRelaunchHistory,
  createFatalErrorHandler,
} from "./crash-recovery";

/** How long the screens must stay put before the banner is re-checked — see `announceScreensChanged`. */
const SCREENS_SETTLE_MS = 1_500;

const NOT_LOGGED_IN: TrackingResult<never> = {
  ok: false,
  message: "You've been signed out — please log in to continue.",
  // Carries the same signal a 401 does. Without it the renderer treats this
  // as an ordinary error and leaves the timer and project list on screen —
  // the local session is already gone, so no retry can ever succeed.
  unauthorized: true,
};

/**
 * Which Hi Day server this agent talks to. Built once the app knows its
 * userData path — see `serverUrlSetting` inside `main()`.
 *
 * Hi Day is self-hostable, so most installs are not talking to hiday.io.
 * The address is read per request rather than captured, because somebody
 * can change it on the login screen while the app is running.
 */
let serverUrlSetting: ServerUrlSetting | null = null;

function apiBaseUrl(): string {
  return serverUrlSetting
    ? serverUrlSetting.current()
    : resolveApiBaseUrl(app.isPackaged);
}

interface AuthStatus {
  loggedIn: boolean;
  email?: string;
  name?: string;
  organisationName?: string;
}

interface StartPairingIpcResult {
  ok: boolean;
  message?: string;
}

/** The Project the timer last ran against — see AuthStore.rememberProject. */
interface LastProject {
  projectId: string;
  taskId: string | null;
}

interface CapturePermissionStatus {
  windowTrackingEnabled: boolean;
  /** What "Track apps & URLs" resolves to — the banners ask only for
   * permissions something will actually use. */
  appUrlTracking: AppUrlTracking;
  screenshotsEnabled: boolean;
  platform: DesktopDevicePlatform;
  screenRecordingGranted: boolean;
  /**
   * Linux/Wayland only: capture works, but through the Screenshot portal,
   * which on GNOME plays the camera-shutter sound and flashes the screen
   * every time — and the silent ScreenCast grant is available to be asked
   * for. The renderer offers that upgrade; capture keeps running meanwhile.
   */
  waylandCaptureIsNoisy: boolean;
  waylandUnsupported: boolean;
  /**
   * macOS + Firefox only: the AX helper needs Accessibility, while every other
   * browser uses Apple Events. Polled rather than read once at launch, since the
   * user can revoke it mid-session — which used to stop Firefox tracking with
   * nothing surfaced. `true` elsewhere so no other platform shows the banner.
   */
  accessibilityGranted: boolean;
  /**
   * macOS only: activity is recorded but this app lacks Accessibility, so
   * keystroke, click and movement counts can't be collected and show "not
   * available". Asked for with the same banner as Firefox's URLs.
   */
  inputCountsNeedAccess: boolean;
  /**
   * Sent rather than duplicated: the renderer cannot import main-process modules
   * (tsconfig.renderer.json pins rootDir to src/renderer), and permission-copy.ts
   * is the single source for user-facing wording.
   */
  accessibilityGuidance: string;
}

// Otherwise userData resolves from package.json's "name" ("desktop"),
// producing a generic ~/.config/desktop directory — set explicitly now,
// before any installs exist, since changing it later orphans the stored
// fingerprint/session and makes every existing install re-register as a
// "new" device.
app.setName("Hi Day");

// A dev run gets its own userData, so it never competes with an installed
// build for the single-instance lock. Without this, `pnpm dev` loses the
// lock to the packaged app autostarted at login and merely raises that
// window — which looks exactly like the dev build failing to start.
// `--user-data-dir` is Chromium's own switch and `getPath` already honours
// it; overriding unconditionally meant a dev run could not be pointed
// anywhere else, which is what an isolated test needs.
if (!app.isPackaged && !app.commandLine.hasSwitch("user-data-dir")) {
  app.setPath("userData", join(app.getPath("appData"), "Hi Day (dev)"));
}

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
/**
 * Set once a real quit is under way. Until then the window's close button
 * hides it to the tray instead, so tracking keeps running — closing the
 * window used to quit the app (and pause the timer) on Windows and Linux.
 */
/**
 * The least time the quitting dialog stays up. Long enough to read as
 * intentional; short enough that an ordinary quit still feels immediate.
 */
const QUIT_PROGRESS_MIN_VISIBLE_MS = 450;

/**
 * The most time quitting will spend emptying the queue. Five seconds is
 * already a long pause when you expected the app to go at once, and a
 * big backlog will not finish inside it — which costs nothing, since
 * queued records go up on the next launch.
 */
const QUIT_DRAIN_LIMIT_MS = intervalFromEnv('WM_QUIT_DRAIN_LIMIT_MS', 5_000);
/**
 * How long a quit waits on Close once it has said what is left for the next
 * launch. Long enough to read; bounded so an unattended quit still ends.
 */
const QUIT_LEFT_NOTICE_MAX_MS = 30_000;

/** The gate's copy lives in `registerIpcHandlers`; the menu needs its own. */
let trayTimerRunning = false;
/** Asks the renderer to do what pressing its own play/stop button does. */
let toggleTimerFromTray: (() => void) | null = null;
/** Asks the renderer to do what clicking a Project row does. */
let trackProjectFromTray: ((projectId: string) => void) | null = null;
/** Asks the renderer to do what its own Log out button does. */
let signOutFromTray: (() => void) | null = null;
/**
 * The session and cached Projects the menu shows, both of which live
 * inside `registerIpcHandlers`. Null until it has run: the menu then
 * reads as signed out.
 */
let trayAccount:
  | (() => {
      session: TraySession | null;
      recentProjects: { id: string; name: string }[];
    })
  | null = null;

let isQuitting = false;
/**
 * Set when the machine is going down rather than the person leaving. A
 * dialog is worse than useless there: nobody is looking, the OS will not
 * wait for it, and holding the quit open risks being killed mid-write —
 * which is precisely what writing the stop down first exists to avoid.
 */
let quittingForPowerEvent = false;
/**
 * Set when Hi Day restarts itself to install an update. The running entry
 * is left open, the way a crash leaves it, so a quick restart carries on
 * as one entry instead of a stop and a fresh start — see
 * `prepareUpdateRestart` and crash recovery at launch.
 */
let keepTimerThroughQuit = false;
/** Assigned once the IPC handlers exist; records why before an update restart. */
let prepareUpdateRestart: (() => void) | null = null;
/** Assigned once the IPC handlers exist; records why before the machine goes down. */
let noteShutdown: (() => void) | null = null;
/** Assigned once the IPC handlers exist; writes to the timer log. */
let writeTimerLog: (event: string, fields?: TimerLogFields) => void = () => {};
/** Assigned once the IPC handlers exist; see `drainBeforeQuit`. */
let drainBeforeQuit: (() => Promise<void>) | null = null;
/** Puts something on screen the instant Quit is pressed. */
let beginQuitProgress: (() => void) | null = null;

/** The tracker's two fixed sizes: the full window and the compact bar. */
const FULL_WINDOW_SIZE = { width: 360, height: 600 };
const COMPACT_WINDOW_SIZE = { width: 360, height: 72 };
const MINI_WINDOW_SIZE = { width: 68, height: 68 };

let urlCaptureService: UrlCaptureService | null = null;
let resolverOrchestrator: ResolverOrchestrator | null = null;
/** URL capture failed to start this login — see `syncUrlCapture`. */
let urlCaptureUnavailable = false;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let syncTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Set once IPC handlers are registered, so the app-lifecycle hooks below
 * (which are wired outside that function) can pause the running timer.
 */
let pauseRunningTimer: ((reason: StopReason) => Promise<void>) | null = null;
/** Set once IPC handlers are registered, like `pauseRunningTimer`: what suspend and wake do with a running timer. */
let holdRunningTimerForSleep: (() => void) | null = null;
let markIdleReturnedOnWake: (() => void) | null = null;
/**
 * Set once IPC handlers are registered: deletes every queued capture and
 * timer action. For a session that has ended for good, whose data can no
 * longer be sent and must not wait on disk for whoever logs in next.
 */
let discardQueuedData: (() => void) | null = null;
/** The latest idle reading, for working out when input stopped as the machine sleeps. */
const IDLE_SAMPLE_INTERVAL_MS = 10_000;
let lastIdleReading: { seconds: number; atMs: number } | null = null;
/** Set alongside the window trackers, which live inside registerIpcHandlers. */
let readCaptureReport: (() => HeartbeatCaptureReport) | null = null;
/** Guards the async pause during before-quit, which must not re-enter. */
let quitPauseComplete = false;

/**
 * Catches whatever would otherwise crash the whole process silently and
 * relaunches into a fresh one instead of leaving the person with a
 * vanished app and no idea why. Safe by construction: everything this app
 * cares about surviving a crash (the session, the running timer, the
 * offline queue) already lives on disk or on the server, not in memory —
 * see AuthStore, OfflineQueueStore and OfflineCache — so a relaunch picks
 * all of it back up, and crash recovery (ADR-0025) carries a running timer
 * on. It does not stop the timer; see `createFatalErrorHandler`.
 */
const handleFatalError = createFatalErrorHandler({
  userDataDir: () => app.getPath("userData"),
  now: Date.now,
  log: (...args) => console.error(...args),
  relaunch: () => app.relaunch(),
  exit: (code) => app.exit(code),
  crashLoop: () => void explainCrashLoop(),
});

/** How long a crash loop waits for Electron to be able to show a dialog at all. */
const CRASH_LOOP_DIALOG_WAIT_MS = 10_000;

/**
 * The crash-loop guard used to exit in silence: the app vanished for good,
 * with nothing to say why or that it could simply be started again. Says
 * so, and offers to — with a clean slate, so the guard does not refuse it.
 *
 * Waits for `ready` first: before it, Linux prints a dialog to stderr
 * instead of showing it. A crash that keeps Electron from ever getting
 * there still exits, after a wait.
 */
async function explainCrashLoop(): Promise<void> {
  const giveUp = setTimeout(() => app.exit(1), CRASH_LOOP_DIALOG_WAIT_MS);
  try {
    await app.whenReady();
    clearTimeout(giveUp);
    const { response } = await dialog.showMessageBox({
      type: "error",
      title: "Hi Day",
      message: "Hi Day keeps closing unexpectedly",
      // "Quit" exits without the usual stop on quit. A timer left running
      // is ended where Hi Day was last seen alive: by crash recovery on the
      // next start, or by the server once the device has been silent for
      // half an hour.
      detail:
        "It crashed several times in a short while, so it has stopped " +
        "restarting itself. Nothing you tracked is lost. If your timer was " +
        "running and you don't start Hi Day again, it stops at the time " +
        "Hi Day closed.\n\nIf this keeps happening, please let us know.",
      buttons: ["Try again", "Quit"],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 0) {
      clearRelaunchHistory(app.getPath("userData"));
      app.relaunch();
    }
  } catch (error) {
    console.error("[fatal] could not explain the crash loop:", error);
  }
  app.exit(1);
}

process.on("uncaughtException", (error) =>
  handleFatalError("exception", error),
);
process.on("unhandledRejection", (reason) =>
  handleFatalError("rejection", reason),
);

// Well under the backend's DEVICE_HEARTBEAT_WINDOW_MINUTES (5 min default —
// see backend/src/devices/device-status.ts) so a normal 60s scheduling
// jitter or one missed beat never flips a genuinely-running device to
// "offline" on the Devices page.
const HEARTBEAT_INTERVAL_MS = 60_000;

/** How long the "tracking stopped" popup is left alone before focusing the
 * window counts as having read it. */
const TRACKING_ALERT_DWELL_MS = 5_000;

// Refreshes Device.lastSeenAt, which is otherwise set once at login — every
// device would flip to "offline" five minutes later while still running.
// Same lifecycle as startUrlCapture/stopUrlCapture.
function startHeartbeat(apiClient: ApiClient, deviceToken: string): void {
  stopHeartbeat();
  const beat = (): void => {
    void apiClient.heartbeat(
      deviceToken,
      app.getVersion(),
      readCaptureReport?.() ?? undefined,
    );
  };
  beat(); // immediately — a fresh login shouldn't wait a full interval to show active
  heartbeatTimer = setInterval(beat, HEARTBEAT_INTERVAL_MS);
}

function stopHeartbeat(): void {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

// How often the pending URL-session queue uploads a batch — see
// desktop/src/main/url-capture/sync-queue.ts and
// docs/url-tracking-api.md. Nothing here is pinned to a specific
// cadence; this just keeps the local SQLite queue from growing unbounded
// between syncs without hammering the endpoint.
const SYNC_INTERVAL_MS = intervalFromEnv("WM_SYNC_INTERVAL_MS", 30_000);

/**
 * The real network-backed `UploadFn` for a logged-in device. A 401 signs
 * out locally like callDeviceApi does, rather than leaving the queue
 * retrying against a revoked session.
 */
function buildUrlSessionUploadFn(
  apiClient: ApiClient,
  authStore: AuthStore,
  deviceToken: string,
  /** "Window titles" — off, page names are left out too, as it promises. */
  keepTitles: () => boolean,
): UploadFn {
  return async (batch) => {
    // The last failed response, for the handling below once the fallback
    // (an older backend rejecting unknown-URL sessions) has had its go.
    let failure: Exclude<TrackingResult<SyncResponseBody>, { ok: true }> | null = null;
    const attempt = await syncWithOlderBackendFallback(batch, async (sessions) => {
      const response = await apiClient.syncUrlSessions(
        deviceToken,
        keepTitles() ? sessions : sessions.map((session) => ({ ...session, title: null })),
      );
      if (response.ok) return { ok: true, acked: response.data.acked };
      failure = response;
      return { ok: false, status: response.status };
    });
    if (attempt.ok) {
      return { acked: attempt.acked };
    }
    // Cast because TypeScript can't see the assignment inside the callback.
    const result = failure as Exclude<TrackingResult<SyncResponseBody>, { ok: true }> | null;
    if (!result) return { acked: [] };

    if (result.unauthorized) {
      authStore.clear();
      stopUrlCapture();
      stopHeartbeat();
      stopSync();
      // Signed out remotely: the token is dead, so nothing queued can be
      // sent any more.
      discardQueuedData?.();
      return { acked: [] };
    }

    // A 4xx other than 401 means the payload itself is wrong, so retrying
    // fails identically — a bug to surface, not a blip. A rejected batch is
    // indistinguishable from an offline one at the queue level, so without
    // this it fails silently. Logs batch size and status only, never a URL.
    const status = result.status;
    if (status !== undefined && status >= 400 && status < 500) {
      console.error(
        `[url-sync] Server REJECTED a batch of ${batch.length} session(s) with HTTP ${status}: ` +
          `${result.message} — this will not succeed on retry; the payload or the endpoint contract is wrong.`,
      );
    } else {
      // 5xx or a transport failure: genuinely worth retrying, so keep it
      // quiet enough not to spam a console during an ordinary outage.
      console.warn(
        `[url-sync] Batch of ${batch.length} session(s) did not sync` +
          `${status === undefined ? " (server unreachable)" : ` (HTTP ${status})`}: ${result.message} — will retry.`,
      );
    }
    return { acked: [] };
  };
}

function startSync(): void {
  stopSync();
  syncTimer = setInterval(() => {
    urlCaptureService?.runSync().catch((error: unknown) => {
      // A failed sync is retried next tick; it must never reach the
      // unhandled-rejection handler, which relaunches the app.
      console.error("[url-capture] sync failed:", error);
    });
  }, SYNC_INTERVAL_MS);
}

function stopSync(): void {
  if (syncTimer) {
    clearInterval(syncTimer);
    syncTimer = null;
  }
}

// macOS, Windows and Linux each have a resolver side-car feeding focus/URL
// events in; anywhere else resolverSpawnConfigForPlatform returns null and
// this degrades to timer/idle-only tracking rather than throwing. Started
// only by `syncUrlCapture`, which owns the lifecycle.
function startUrlCapture(
  deviceId: string,
  owner: string,
  upload: UploadFn,
): UrlCaptureService {
  urlCaptureService?.stop();
  resolverOrchestrator?.stop();

  urlCaptureService = new UrlCaptureService({
    deviceId,
    owner,
    userDataDir: app.getPath("userData"),
    powerMonitor,
    logger: (line) => console.log(line),
    upload,
  });
  urlCaptureService.start();

  const spawnConfig = resolverSpawnConfigForPlatform();
  if (spawnConfig) {
    const service = urlCaptureService;
    resolverOrchestrator = new ResolverOrchestrator({
      spawnConfig,
      reportEvent: (event) => service.reportEvent(event),
      logger: (line) => console.log(line),
      debugSink: buildDebugSink(),
      ...unreadableBrowserOptions(),
      // The macOS side-car polls for focus by spawning osascript every
      // 1.5s — tens of thousands of processes a day if left running off
      // the clock. It reports the window in front as it starts, so it can.
      runOnlyWhileTimerRuns: process.platform === "darwin",
    });
    resolverOrchestrator.start();
  } else {
    resolverOrchestrator = null;
  }

  return urlCaptureService;
}

/** Browsers running without their accessibility tree right now, by display name. */
function findBlindBrowserNames(): string[] {
  try {
    const report = new BrowserRestartService().findBlind();
    const names = [
      ...report.restartable.map((browser) => browser.command),
      ...report.manual.map((entry) => entry.browser.command),
    ].map(displayName);
    return [...new Set(names)];
  } catch {
    return []; // A /proc read that fails says nothing either way.
  }
}

/**
 * Lets a browser window whose URL cannot be read count as "URL unknown"
 * instead of vanishing — a Linux browser opened without its accessibility
 * tree, typically from a web-app shortcut, is the case that prompted it.
 */
function unreadableBrowserOptions(): {
  identifyBrowser?: (app: string) => string | null;
  platformSource?: Source;
} {
  const platform = process.platform;
  if (platform !== "linux" && platform !== "darwin" && platform !== "win32") {
    return {};
  }
  const registry = loadBrowserRegistry();
  const sources: Record<RegistryPlatform, Source> = {
    linux: "atspi",
    darwin: "apple-events",
    win32: "uia",
  };
  return {
    identifyBrowser: (appName) => identifyBrowser(registry, platform, appName),
    platformSource: sources[platform],
  };
}

// Opt-in only (URL_TRACKING_CONTEXT.md's pinned rule: "never log a full
// URL at info level or above... the debug log is opt-in") — an env var
// rather than a persisted setting for now, since this is a
// developer/support diagnostic, not an end-user-facing preference.
// Writes raw+normalized readings to userData, never to the regular log.
function buildDebugSink(): DebugSink {
  if (process.env.HIDAY_DEBUG_URL_CAPTURE !== "1") {
    return new NullDebugHarness();
  }
  return new DebugHarness(
    join(app.getPath("userData"), "url-capture-debug.jsonl"),
  );
}

/** URL capture and its resolver both follow the timer — see ResolverOrchestrator. */
function setUrlCaptureTimerRunning(running: boolean): void {
  urlCaptureService?.setTimerRunning(running);
  resolverOrchestrator?.setTimerRunning(running);
}

function stopUrlCapture(): void {
  resolverOrchestrator?.stop();
  resolverOrchestrator = null;
  urlCaptureService?.stop();
  urlCaptureService = null;
}

/** False until startup has built the first window — see `reopenMainWindow`. */
let startupComplete = false;

/**
 * Startup is not the only thing that reaches here: `second-instance` fires
 * the moment a second launch happens, which can be *while* startup is still
 * awaiting `registerIpcHandlers` (it opens the SQLite queue and runs its
 * migrations — seconds on a slow disk). This used to assign straight over
 * `mainWindow`, so the window startup made a moment later orphaned the one
 * already on screen: two Hi Days, two clocks, seconds apart.
 *
 * The orphan was not inert — `ipcMain` handlers are process-wide, so its
 * renderer kept polling and showing live figures — but every push the main
 * process makes goes to `mainWindow` alone, so the idle prompt only ever
 * reached the other one. Closing the orphan ran the close prompt against
 * the tracked window and took both down.
 *
 * There is exactly one window, and everything here depends on that: raise
 * the one that exists rather than build a second.
 */
function createWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    console.log("[window] raised the existing window");
    showMainWindow();
    return;
  }

  const window = new BrowserWindow({
    ...FULL_WINDOW_SIZE,
    useContentSize: true,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    // The renderer draws its own title bar (drag region, minimise, close).
    frame: false,
    // Lets the smallest view be a rounded square with nothing behind
    // its corners; every other view paints its own background.
    transparent: true,
    backgroundColor: "#00000000",
    // A shadow is drawn round the window box, not the rounded square
    // inside it, which would ring the smallest view in grey.
    hasShadow: false,
    // Window/taskbar icon. Only Linux reads it — Windows and macOS take the
    // packaged app's icon (electron-builder.yml) — but setting it always
    // also gives `pnpm dev` the right icon instead of Electron's default.
    icon: join(__dirname, "assets/icon.png"),
    webPreferences: {
      preload: join(__dirname, "../preload/preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow = window;
  console.log("[window] opened");
  void window.loadFile(join(__dirname, "../renderer/index.html"));
  window.on("close", (event) => {
    // `handleCloseRequest` acts on the tracked window. For any other one
    // that is the wrong window entirely: pressing its close button ran the
    // *tracked* window's close prompt and left this one open — "I tried to
    // close the other app but it is not actually closed". Nothing above can
    // produce a second window any more; this is here so that if anything
    // ever does, the person can still get rid of it.
    if (mainWindow !== window) return;
    if (isQuitting) return;
    event.preventDefault();
    handleCloseRequest();
  });
  // Windows logoff/shutdown closes windows without a before-quit first;
  // hiding there would hold the session open.
  window.on("session-end", () => {
    isQuitting = true;
    noteShutdown?.();
  });
  window.on("closed", () => {
    // Only while it is still the tracked one. Clearing it unconditionally
    // is what turned a single duplicate into a run of them: a stale window
    // closing left `mainWindow` null with a live window still on screen,
    // and the next reopen built another beside it.
    if (mainWindow === window) mainWindow = null;
  });
}

/**
 * `focus()` is refused from a process that does not own the foreground —
 * the tray-click case — leaving the window restored but behind
 * everything; an always-on-top pass is what actually raises it. Restores
 * whatever pinning was in force, since the smaller bars pin on purpose.
 */
function forceToFront(): void {
  if (!mainWindow) return;
  const pinned = mainWindow.isAlwaysOnTop();
  mainWindow.setAlwaysOnTop(true, pinLevel(process.platform));
  mainWindow.moveTop();
  if (!pinned) mainWindow.setAlwaysOnTop(false);
  mainWindow.focus();
}

/**
 * On top of the other windows, without the keyboard focus: for someone
 * typing elsewhere, whose keystrokes must stay in the app they are in.
 * `showInactive` leaves focus alone, and the always-on-top pass does the
 * stacking `focus()` would otherwise have done. A pinned bar stays pinned.
 */
/** Long enough for an X11 window manager to have mapped the window. */
const RAISE_AFTER_SHOW_MS = 300;

function bringForwardWithoutFocus(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    // Closed outright — a new window is the only way to show anything.
    createWindow();
    return;
  }
  const window = mainWindow;
  const pinned = window.isAlwaysOnTop();
  const raise = (): void => {
    if (window.isDestroyed()) return;
    window.setAlwaysOnTop(true, pinLevel(process.platform));
    window.moveTop();
    if (!pinned) window.setAlwaysOnTop(false);
  };
  // A window coming back on screen is placed under the focused one, and a
  // raise sent before the window manager has finished showing it is lost.
  // `show` fires before that, hence the wait.
  if (!window.isVisible() || window.isMinimized()) {
    window.once("show", () => setTimeout(raise, RAISE_AFTER_SHOW_MS));
  }
  // `showInactive` maps a hidden window but leaves a minimised one in the
  // taskbar, raised in the stack yet still out of sight; and `restore()`
  // takes the focus. Hidden first, it comes back as a new, unfocused window.
  if (window.isMinimized()) window.hide();
  window.showInactive();
  raise();
}

function showMainWindow(): void {
  // `isDestroyed` as well as null: every method below throws on a destroyed
  // window, and `createWindow` treats the two the same.
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  forceToFront();
}

/**
 * The person opening Hi Day again from the tray, the dock or a second
 * launch. Closing only hides the window, so the renderer never reloads —
 * this tells it to re-read the day's time from the server instead.
 */
function reopenMainWindow(): void {
  // A second launch (or a deep link) arriving while this instance is still
  // starting: the window it is asking for is already on its way, and
  // building one here would race startup's own. `app.isReady()` is not the
  // question — the app is ready well before the first window exists.
  if (!startupComplete) return;
  const wasHidden = mainWindow !== null && !mainWindow.isVisible();
  showMainWindow();
  if (wasHidden) mainWindow?.webContents.send("window:reopened");
}

/**
 * Closing the window either hides it to the tray, where tracking carries
 * on, or quits — which stops the timer. The renderer asks which, in its own
 * styled prompt, until the person ticks "Remember my choice"; the tray menu
 * can undo that. Its answer comes back through `applyCloseAction`.
 */
function handleCloseRequest(): void {
  if (!mainWindow) return;
  const remembered = rememberedCloseAction(app.getPath("userData"));
  if (remembered) {
    applyCloseAction(remembered);
    return;
  }
  mainWindow.webContents.send("window:closeRequested");
}

function applyCloseAction(action: CloseAction): void {
  if (action === "quit") app.quit();
  else mainWindow?.hide();
}

const WINDOW_SIZES = {
  full: FULL_WINDOW_SIZE,
  compact: COMPACT_WINDOW_SIZE,
  mini: MINI_WINDOW_SIZE,
} as const;

let windowMode: WindowMode = "full";

/** `setContentSize` keeps the top-left fixed, so shrinking must put the
 * widget back where they had it, not where the big window sat. */
let smallViewPosition: { x: number; y: number } | null = null;

function clampToDisplay(x: number, y: number, width: number, height: number) {
  const area = screen.getDisplayMatching({ x, y, width, height }).workArea;
  return {
    x: Math.round(
      Math.min(Math.max(x, area.x), Math.max(area.x, area.x + area.width - width)),
    ),
    y: Math.round(
      Math.min(Math.max(y, area.y), Math.max(area.y, area.y + area.height - height)),
    ),
  };
}

/** Sizes the window for the current view. Some window managers ignore a
 * programmatic resize on a non-resizable window, so it is unlocked just for
 * the resize. */
function applyWindowSize(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const size = WINDOW_SIZES[windowMode];
  mainWindow.setResizable(true);
  mainWindow.setContentSize(size.width, size.height);
  mainWindow.setResizable(false);
}

function setWindowMode(mode: WindowMode, centre = false): void {
  const leavingSmallView = windowMode !== "full" && mode === "full";
  if (leavingSmallView && mainWindow) {
    const [x, y] = mainWindow.getPosition();
    smallViewPosition = { x, y };
  }

  windowMode = mode;
  if (!mainWindow) return;
  applyWindowSize();
  positionForMode(mode, centre);
  // A resize can leave a platform repainting the creation colour behind
  // the page, framing the rounded square in chalk.
  mainWindow.setBackgroundColor(mode === "mini" ? "#00000000" : "#f8f6f1");
  applyPinning();
}

function positionForMode(mode: WindowMode, centre: boolean): void {
  if (!mainWindow) return;
  const [x, y] = mainWindow.getPosition();
  const { width, height } = mainWindow.getBounds();

  if (mode === "full" && centre) {
    // Centred on the display the widget was on, not the primary one.
    const area = screen.getDisplayMatching({ x, y, width, height }).workArea;
    const placed = clampToDisplay(
      area.x + Math.round((area.width - width) / 2),
      area.y + Math.round((area.height - height) / 2),
      width,
      height,
    );
    mainWindow.setPosition(placed.x, placed.y);
    return;
  }

  if (mode !== "full" && smallViewPosition) {
    const placed = clampToDisplay(
      smallViewPosition.x,
      smallViewPosition.y,
      width,
      height,
    );
    mainWindow.setPosition(placed.x, placed.y);
  }
}

/** See `shouldPin`: both small views follow one preference. */
function applyPinning(): void {
  if (!mainWindow) return;
  mainWindow.setAlwaysOnTop(
    shouldPin(windowMode, compactAlwaysOnTop(app.getPath("userData"))),
    pinLevel(process.platform),
  );
}

/**
 * The way back to a window hidden by its close button. Not every Linux
 * desktop shows tray icons (stock GNOME needs the AppIndicator extension);
 * there, launching Hi Day again brings the window back via second-instance.
 */
function createTray(): void {
  const iconSize = process.platform === "win32" ? 16 : 22;
  const image = nativeImage
    .createFromPath(join(__dirname, "assets/icon-idle.png"))
    .resize({ width: iconSize, height: iconSize });
  tray = new Tray(image);
  tray.setToolTip("Hi Day");
  refreshTrayMenu();
  tray.on("click", reopenMainWindow);
  // Whatever was decided before this existed — see
  // `recordingIndicatorState`. Not the idle image above, which is only
  // the placeholder this is built from.
  applyRecordingIndicator(recordingIndicatorState);
}

/** Best-effort: an icon that will not load must never take the app
 * down with it. */
/**
 * What the indicator was last told, so a tray that does not exist yet can
 * catch up. The gates are primed inside `registerIpcHandlers`, awaited
 * two lines before `createTray`, so a relaunch onto a running timer
 * announced it to a null `tray` and the tray was then built idle.
 */
let recordingIndicatorState = false;

function applyRecordingIndicator(isRecording: boolean): void {
  recordingIndicatorState = isRecording;
  const indicator = recordingIndicatorFor(process.platform, isRecording);
  const load = (file: string) =>
    nativeImage.createFromPath(join(__dirname, "assets", file));

  try {
    if (tray) {
      const size = process.platform === "win32" ? 16 : 22;
      tray.setImage(
        load(indicator.trayIcon).resize({ width: size, height: size }),
      );
      tray.setToolTip(indicator.tooltip);
    }
    if (mainWindow && process.platform === "win32") {
      mainWindow.setOverlayIcon(
        indicator.overlayIcon
          ? load(indicator.overlayIcon).resize({ width: 16, height: 16 })
          : null,
        indicator.tooltip,
      );
    }
    if (process.platform === "darwin") app.dock?.setBadge(indicator.dockBadge);
  } catch (error) {
    console.log(`[recording-indicator] skipped: ${String(error)}`);
  }
}

/**
 * What the menu was last built from. Some callers run on every status
 * poll, and rebuilding an unchanged menu can snap an open one shut under
 * AppIndicator.
 */
let lastTrayMenuState: string | null = null;

function refreshTrayMenu(): void {
  if (!tray) return;
  const userDataDir = app.getPath("userData");
  const pinned = compactAlwaysOnTop(userDataDir);
  const account = trayAccount?.() ?? { session: null, recentProjects: [] };
  const state: TrayMenuState = {
    session: account.session,
    timerRunning: trayTimerRunning,
    recentProjects: account.recentProjects,
    webAppUrl: resolveWebAppUrl(app.isPackaged, cachedWebAppUrl(userDataDir)),
    compactAlwaysOnTop: pinned,
    autoStartTimer: autoStartTimerEnabled(userDataDir),
    closeChoiceRemembered: rememberedCloseAction(userDataDir) !== null,
  };
  const key = JSON.stringify(state);
  if (key === lastTrayMenuState) return;
  lastTrayMenuState = key;
  tray.setContextMenu(
    Menu.buildFromTemplate(
      trayMenuTemplate(state, {
        openApp: reopenMainWindow,
        toggleTimer: () => toggleTimerFromTray?.(),
        trackProject: (projectId) => trackProjectFromTray?.(projectId),
        signOut: () => runDetached("tray sign-out", confirmSignOutFromTray),
        openWeb: (url) => runDetached("open link", () => shell.openExternal(url)),
        toggleCompactAlwaysOnTop: () => {
          setCompactAlwaysOnTop(userDataDir, !pinned);
          applyPinning();
          refreshTrayMenu();
        },
        toggleAutoStartTimer: () => {
          setAutoStartTimer(userDataDir, !autoStartTimerEnabled(userDataDir));
          refreshTrayMenu();
        },
        forgetCloseChoice: () => {
          rememberCloseAction(userDataDir, null);
          refreshTrayMenu();
        },
        checkForUpdates: () => runDetached("update check", checkForUpdatesFromTray),
        showAbout: () => runDetached("about", showAboutFromTray),
        quit: () => app.quit(),
      }),
    ),
  );
}

/**
 * Signing out costs a trip to the browser to sign back in, and pauses a
 * running timer — too much for one stray click on a menu item.
 */
async function confirmSignOutFromTray(): Promise<void> {
  const { response } = await dialog.showMessageBox({
    type: "question",
    message: "Sign out of Hi Day?",
    detail: trayTimerRunning
      ? "Your timer will be paused, and signing back in means approving this device in your browser again."
      : "Signing back in means approving this device in your browser again.",
    buttons: ["Sign out", "Cancel"],
    defaultId: 1,
    cancelId: 1,
  });
  if (response === 0) signOutFromTray?.();
}

/** Always answers, even with "nothing found": a click that shows nothing reads as broken. */
async function checkForUpdatesFromTray(): Promise<void> {
  const outcome = await manualUpdateOutcome(
    getAutoUpdateState(),
    app.isPackaged && supportsSilentAutoUpdate(process.platform),
    checkForUpdatesNow,
    () => checkForUpdate(app.getVersion()),
  );
  const shown = updateDialogFor(outcome, app.getVersion());
  const { response } = await dialog.showMessageBox({
    type: "info",
    message: shown.message,
    detail: shown.detail,
    buttons: shown.buttons,
    defaultId: 0,
    cancelId: shown.buttons.length - 1,
  });
  if (response !== 0) return;
  if (shown.action === "restart") {
    // As the window's own restart button does — see `update:restart`.
    isQuitting = true;
    prepareUpdateRestart?.();
    restartToApplyUpdate();
  } else if (shown.action === "openReleases") {
    await shell.openExternal(RELEASES_PAGE_URL);
  }
}

/** A message box rather than `app.showAboutPanel`, which Linux barely has. */
async function showAboutFromTray(): Promise<void> {
  await dialog.showMessageBox({
    type: "info",
    message: "Hi Day",
    detail: `Version ${app.getVersion()}`,
    buttons: ["OK"],
  });
}

async function registerIpcHandlers(): Promise<void> {
  const authStore = new AuthStore(app.getPath("userData"));
  // Remembered once Spotlight gives an answer (it takes a few hundred ms,
  // and the banner asks every 15s). A lookup that fails — Spotlight busy at
  // login, or indexing off — isn't remembered, and counts as installed, so
  // the banner errs towards asking rather than hiding.
  let firefoxInstalled: boolean | null = null;
  const isFirefoxInstalled = async (): Promise<boolean> => {
    if (firefoxInstalled === null) {
      firefoxInstalled = await new InstalledBrowserDetector().lookup(
        "org.mozilla.firefox",
      );
    }
    return firefoxInstalled ?? true;
  };
  const isWaylandScreenshotGranted = (): boolean => {
    const userDataDir = app.getPath("userData");
    if (hasWaylandScreenshotGrant(userDataDir)) return true;
    // A grant an older version kept in the session moves to setup-state the
    // first time it's seen, so the next sign-out doesn't take it along.
    if (authStore.load()?.waylandScreenshotGranted === true) {
      markWaylandScreenshotGranted(userDataDir);
      return true;
    }
    return false;
  };
  // The silent Wayland path — GNOME's Screenshot portal plays a shutter
  // sound and flashes the screen on every capture; ScreenCast does neither.
  const waylandSilentCapture = new WaylandSilentCapture({
    loadToken: (setup) => waylandScreenCastToken(app.getPath("userData"), setup),
    saveToken: (setup, token) =>
      rememberWaylandScreenCastToken(app.getPath("userData"), setup, token),
    currentSetup: currentScreenSetupKey,
    screenCast: captureScreenViaScreenCast,
    isAvailable: isSilentScreenCastAvailable,
  });
  /**
   * The last answers the server gave, so this app can still be used when
   * nobody can answer (docs/adr/0025-...). Everything read through
   * `cachedDeviceRead` below writes through to it on the way past.
   */
  // `runningSeenAt` on the server's clock: crash recovery can send it as a
  // stop's end time. `serverClock` is only read once something is running.
  const offlineCache: OfflineCache = new OfflineCache(
    app.getPath("userData"),
    undefined,
    (): Date => new Date(serverClock.nowMs()),
  );
  /**
   * The server's clock, for every instant main stamps and later sends. A
   * stop stamped with a clock running ahead used to be refused, and the
   * timer kept running after the person stopped it. Kept in the offline
   * cache, so a launch that starts offline still knows the offset.
   */
  const serverClock: ServerClock = new ServerClock({
    read: (): number | null => offlineCache.read().serverClockOffsetMs,
    write: (offsetMs) => offlineCache.remember({ serverClockOffsetMs: offsetMs }),
  });
  /** An idle stretch the timer is stopped for, until it is kept or discarded. */
  const idleHoldStore = new IdleHoldStore(app.getPath("userData"));
  // Backed by the cache rather than memory, so a timer started offline can
  // still be stopped after a restart — before this, it could not.
  const pendingOps = new PendingTimerOps(
    app.getPath("userData"),
    {
      read: () => offlineCache.read().runningEntry,
      write: (entry) => offlineCache.rememberRunning(entry),
    },
    { serverNow: () => serverClock.nowIso(), sealer: safeStorageSealer },
  );
  serverUrlSetting = new ServerUrlSetting(
    app.getPath("userData"),
    app.isPackaged,
  );
  const apiClient = new ApiClient(apiBaseUrl, offlineSimulated);
  apiClient.onServerTime((serverNow, sentAtMs, receivedAtMs) =>
    serverClock.observe(serverNow, sentAtMs, receivedAtMs),
  );

  // The offline queue (docs/TECH_DESIGN.md §4): every app-event and
  // screenshot is persisted to SQLite before it's sent, and drained in
  // batches on a periodic, jittered tick — a dropped connection holds data
  // rather than losing it, and a failed batch retries with backoff instead
  // of being dropped. One queue instance serves both capture kinds.
  const offlineQueueStore = await OfflineQueueStore.create(
    join(app.getPath("userData"), "offline-queue.db"),
  );
  const offlineQueue = new OfflineQueue(offlineQueueStore);

  // Everything queued is stamped with who was logged in, and only ever
  // sent for that same person: the backend keeps one Device for whoever
  // logs in on this machine, so a token alone would upload A's offline
  // backlog under B's login (pre-launch audit, 2026-11-02).
  const currentOwner = (): string | null => {
    const session = authStore.load();
    return session ? sessionOwner(session) : null;
  };
  offlineQueue.setOwnerSource(currentOwner);
  pendingOps.setOwnerSource(currentOwner);
  // Hours the server would not take. They used to be dropped in silence,
  // which left somebody to find the hole in their own timesheet weeks
  // later; now they are told while they can still remember what they were
  // doing — once, whichever flush met the refusal, a click's included.
  const timerLog = new TimerLog(app.getPath("userData"));
  writeTimerLog = (event, fields) => timerLog.write(event, fields);
  /**
   * The last stop Hi Day made itself, on disk so the reminder can say why
   * even after a relaunch. Cleared by the person's own start or stop.
   */
  const lastStopStore = new LastStopStore(app.getPath("userData"));
  const rememberAppStop = (
    reason: StopReason,
    at: string,
    tracking: { projectId: string | null; taskId: string | null } | null,
    idleMinutes?: number,
  ): void => {
    lastStopStore.save({
      reason,
      at,
      projectId: tracking?.projectId ?? null,
      taskId: tracking?.taskId ?? null,
      ...(idleMinutes !== undefined ? { idleMinutes } : {}),
    });
    timerLog.write("app-stop", { reason, at });
  };
  pendingOps.setLog((event, fields) => timerLog.write(event, fields));
  timerLog.write("launch", { version: app.getVersion() });
  pendingOps.onRefused((refused) => {
    mainWindow?.webContents.send("tracking:refused", refused);
  });
  // Rows queued by a version that did not record owners. If somebody is
  // still logged in from then, they were that person's; if nobody is,
  // they stay unowned and are deleted at the next login.
  const ownerAtLaunch = currentOwner();
  if (ownerAtLaunch) {
    offlineQueue.adoptUnowned(ownerAtLaunch);
    pendingOps.adoptUnowned(ownerAtLaunch);
  }
  const urlSessionsPath = join(app.getPath("userData"), "url-sessions.sqlite");

  /** Deletes every queued capture and timer action not belonging to `owner`. */
  function discardOtherOwnersData(owner: string): void {
    const captures = offlineQueue.discardOtherOwners(owner);
    const timerOps = pendingOps.discardOtherOwners(owner);
    // URL capture is stopped while logged out, so no store is open here.
    // Never throws: unopenable, the file is deleted instead.
    const urls = UrlSessionStore.forgetOtherOwnersAt(urlSessionsPath, owner) ?? 0;
    // A fresh login is a fresh chance for URL capture that failed to start.
    urlCaptureUnavailable = false;
    if (captures + timerOps + urls > 0) {
      // Counts only — never what was in them.
      console.warn(
        `[auth] discarded data from an earlier login: ${captures} capture(s), ${timerOps} timer action(s), ${urls} URL session(s)`,
      );
    }
  }

  /**
   * Deletes every queued screenshot, window sample, activity sample and URL
   * of a session that has ended, once nothing more can be sent for it.
   *
   * **Queued timer actions are deliberately kept.** They are the hours
   * somebody worked, and a session ending is not a reason to delete them —
   * a remote sign-out in the middle of an offline stretch used to do
   * exactly that, with nothing said. They survive because they cannot
   * reach the wrong timesheet: each one carries its owner, the person it
   * belongs to replays it when they log back in, and anybody else logging
   * in deletes it (`discardOtherOwnersData`).
   *
   * Captures do not follow them, and the difference is the point: a
   * screenshot and a browsing history belong to the session that took
   * them, and leaving those on a shared machine is a disclosure. Hours are
   * pay.
   */
  function discardEndedSessionCaptures(): void {
    const captures = offlineQueue.discardAll();
    // Never throws: this runs while handling a revoked session, and
    // unopenable, the file is deleted instead.
    const urls = UrlSessionStore.forgetAllAt(urlSessionsPath) ?? 0;
    if (captures + urls > 0) {
      // Counts only — never what was in them.
      console.warn(
        `[auth] discarded unsent captures from the ended session: ${captures} capture(s), ${urls} URL session(s)`,
      );
    }
  }
  discardQueuedData = discardEndedSessionCaptures;

  /**
   * Uploads the logged-in person's whole backlog, rows waiting out a retry
   * included, for as long as it keeps going up. Stops at the first attempt
   * that makes no progress — offline, or the server refusing — and what is
   * left is deleted by the caller. No time limit: online, a large backlog
   * is this person's tracked work, and deleting it to save a wait would
   * lose it. Each request is still bounded by the API client's timeout.
   */
  async function sendBacklogBeforeLogout(): Promise<void> {
    // The part-finished activity period is otherwise only emitted once
    // the timer-stop reaches the sampler — after the session is cleared,
    // when the queue no longer accepts it, so the last minutes of
    // activity were lost. Closing it now queues it with everything else.
    await activitySampler.flush();
    // Timer actions count too. They are kept rather than deleted when the
    // session ends, but this is the last moment the token still works —
    // sending them now means the person does not wait for their next login
    // to see the hours land. `retryNow` because a replay the server asked
    // us to back off from would otherwise sit out this whole loop.
    pendingOps.retryNow();
    const unsent = (): number =>
      offlineQueue.pendingCount() +
      pendingOps.load().length +
      (urlCaptureService?.unsentCount() ?? 0);
    let before = unsent();
    while (before > 0) {
      await Promise.all([
        offlineQueue.flushAll({ ignoreBackoff: true }).catch(() => {}),
        flushPendingOps().catch(() => {}),
        urlCaptureService?.drainOnce().catch(() => {}) ?? Promise.resolve(),
      ]);
      const after = unsent();
      if (after >= before) return;
      before = after;
    }
  }

  const appEventUploader = new AppEventUploader(
    authStore,
    apiClient,
    offlineQueue,
  );
  offlineQueue.registerSender(appEventUploader);

  // Fills WindowSampler's Wayland gap via AT-SPI2 (see docs/adr/0016-...) —
  // started unconditionally at app startup, independent of login/timer
  // state, same as the other capture-adjacent infrastructure here: it's a
  // passive listener with negligible cost while idle, and WindowSampler
  // itself already gates on windowTrackingEnabled && timerRunning before
  // ever consulting it. Linux-only — the accessibility bus this depends on
  // doesn't exist on macOS/Windows.
  const gnomeWindowFocusTracker =
    process.platform === "linux"
      ? new GnomeWindowFocusTracker({ logger: (line) => console.log(line) })
      : null;
  void gnomeWindowFocusTracker?.start();

  // Read before AT-SPI: X11 sees every XWayland client, including the
  // applications that publish no accessibility tree at all (PyCharm and
  // other JetBrains IDEs among them). Linux-only, and harmless where there
  // is no X display — it simply reports nothing and AT-SPI answers instead.
  const x11WindowTracker =
    process.platform === "linux"
      ? new X11WindowTracker({ logger: (line) => console.log(line) })
      : null;
  void x11WindowTracker?.start();
  readCaptureReport = () => {
    const platform = toDevicePlatform(process.platform);
    return {
      appCapture: assessAppCapture({
        platform,
        isWayland: isWaylandSession(),
        x11: x11WindowTracker?.state ?? 'down',
        atspi: gnomeWindowFocusTracker?.state ?? 'down',
        atspiFailure: gnomeWindowFocusTracker?.failureReason ?? null,
        // Never loaded on Linux: inside Electron on Wayland it segfaults.
        nativeAddonLoaded: platform !== 'linux' && loadActiveWindowModule() !== null,
      }),
      urlCapture: assessUrlCapture({
        resolver: resolverOrchestrator?.healthSnapshot() ?? null,
        // Scanned only while URL capture runs: off, there is nothing to report.
        blindBrowsers:
          platform === "linux" && resolverOrchestrator ? findBlindBrowserNames() : [],
      }),
      displaySession: describeDisplaySession(platform, readSessionEnvironment()),
    };
  };

  // Linux-only, best-effort — see gnome-idle-monitor.ts.
  const gnomeIdleMonitor =
    process.platform === "linux"
      ? new GnomeIdleMonitor({ logger: (line) => console.log(line) })
      : null;

  // Declared up here, not with the other capture state below, because the
  // sink closes over it.
  let windowTrackingEnabled = false;

  const windowSampler = new WindowSampler({
    // "Window titles" decides only whether the title rides along; whether
    // apps are sampled at all is `appUrlTracking`'s call.
    sink: (sample) =>
      appEventUploader.enqueue(
        windowTrackingEnabled ? sample : { ...sample, title: null },
      ),
    getX11Focus: () => x11WindowTracker?.getLastFocus() ?? null,
    getGnomeFocus: () => gnomeWindowFocusTracker?.getLastFocus() ?? null,
  });

  const activitySampleUploader = new ActivitySampleUploader(
    authStore,
    apiClient,
    offlineQueue,
  );
  offlineQueue.registerSender(activitySampleUploader);

  // Reads idle rather than hooking input: a segment counts as active when
  // the last input landed inside it. Same reading the idle banner uses, so
  // activity needs no native input hook (see docs/adr/0013-...).
  const readIdleSeconds = async (): Promise<number> => {
    const gnomeMs = await gnomeIdleMonitor?.getIdleMilliseconds();
    if (gnomeMs !== null && gnomeMs !== undefined) {
      return Math.floor(gnomeMs / 1000);
    }
    return powerMonitor.getSystemIdleTime();
  };
  /**
   * The one place that knows how to get someone's attention, so nothing
   * takes over the screen while they work: nothing if they are already
   * looking at Hi Day; if they have been active in the last minute, the
   * window on top with a notification but without the keyboard focus; and
   * only otherwise the window brought forward and focused.
   * Update notices, the stop alert and the renderer's prompts
   * (`window:surface`) all come through here.
   *
   * `announceInWindow` adds the message to the window when it is raised —
   * for callers with nothing of their own on screen. The renderer's prompts
   * already show themselves in the window.
   */
  const getAttention = async (
    copy: { title: string; body: string },
    announceInWindow: boolean,
  ): Promise<void> => {
    const action = decideSurface(
      {
        exists: mainWindow !== null && !mainWindow.isDestroyed(),
        visible: mainWindow?.isVisible() ?? false,
        focused: mainWindow?.isFocused() ?? false,
        minimized: mainWindow?.isMinimized() ?? false,
      },
      await readIdleSeconds(),
    );
    console.log(`[surface-window] ${action}: ${copy.title}`);
    if (action === "nothing") return;

    // First and always: on Wayland a background app cannot raise itself,
    // so a clickable notification is the only reliable mechanism.
    if (Notification.isSupported()) {
      surfaceNotification?.close();
      surfaceNotification = new Notification({ title: copy.title, body: copy.body });
      surfaceNotification.on("click", showMainWindow);
      surfaceNotification.show();
    }
    if (action === "present") {
      bringForwardWithoutFocus();
      return;
    }

    showMainWindow();
    // The renderer owns which view is drawn, so asking it to go full keeps
    // the two in step, and it renders the message in-window.
    if (announceInWindow) mainWindow?.webContents.send("window:surfaced", copy);

    try {
      if (process.platform === "darwin") {
        // The one platform that lets a background app take the foreground.
        // `dock` is null only in a tray-only build, which this is not.
        app.focus({ steal: true });
        app.dock?.bounce("informational");
      } else {
        // Windows refuses the focus steal and flashes the taskbar instead;
        // on Linux this sets the urgency hint, which GNOME ignores.
        mainWindow?.flashFrame(true);
        mainWindow?.once("focus", () => mainWindow?.flashFrame(false));
      }
    } catch (error) {
      console.log(`[surface-window] attention failed: ${String(error)}`);
    }
  };
  // Callers pass a reason and never touch a window themselves.
  installSurfaceHandler(
    (request) => getAttention(surfaceCopy(request), true),
    (line) => console.log(line),
  );

  // Keystroke, click and movement counts — a global input hook, unlike the
  // percentage, so where one can't run (Wayland, no macOS permission, a
  // refused hook) periods carry null counts and the percentage is untouched.
  const inputCounter = new InputCounter({
    blocker: () =>
      inputHookBlocker({
        platform: process.platform,
        isWayland: isWaylandSession(),
        macInputTrusted: () => systemPreferences.isTrustedAccessibilityClient(false),
      }),
    loadHook: () => loadUiohook((line) => console.log(line)),
    log: (line) => console.log(line),
  });
  const activitySampler = new ActivitySampler(activitySampleUploader.enqueue, {
    readIdleSeconds,
    takeInputCounts: () => inputCounter.take(),
  });
  let activityTicker: ReturnType<typeof setInterval> | null = null;
  let idleSampleTicker: ReturnType<typeof setInterval> | null = null;

  const screenshotUploader = new ScreenshotUploader(
    authStore,
    apiClient,
    offlineQueue,
  );
  offlineQueue.registerSender(screenshotUploader);
  const screenshotSampler = new ScreenshotSampler({
    sink: screenshotUploader.upload,
    isWaylandScreenshotGranted,
    captureWaylandSilently: () => waylandSilentCapture.capture(),
    isScreenLocked,
  });

  offlineQueue.start();

  // Window tracking and screenshot capture each only run while BOTH are
  // true: the org has that capture's setting on, AND a timer is actually
  // running right now (Hubstaff-style — not merely "logged in"). All
  // signals are independently polled (server is authoritative for each —
  // settings can change from the web console, and the timer can be
  // started/stopped from the web console or another device, see
  // docs/adr/0006-...), and any one flipping recomputes both.
  let appUrlTracking: AppUrlTracking = "off";
  let allowedApps: AllowedApps = "all";
  /** Held so it can be withdrawn once read — see `dismissTrackingAlert`. */
  let trackingNotification: Notification | null = null;
  /** Replaces rather than stacks: two of these say the same thing. */
  let surfaceNotification: Notification | null = null;
  /** The tray's own start/stop confirmation, kept apart from the alert above. */
  let timerNotification: Notification | null = null;
  let trackingAlertDwell: ReturnType<typeof setTimeout> | null = null;
  let activityTrackingEnabled = true;
  /** Null until settings land once, so priming and the first poll are not
   * mistaken for a change and do not split anybody's entry at launch. */
  let lastActivityTracking: boolean | null = null;
  let screenshotsEnabled = false;
  let screenshotFrequencyMs = DEFAULT_SCREENSHOT_INTERVAL_MS;
  let timerRunning = false;
  /** What the renderer was last told about capture being paused. */
  let capturePauseAnnounced = false;

  /**
   * Whether capture may run at all right now. Tracking time has no such
   * limit — an outage is no reason to stop paying somebody — but capture
   * does: these settings say whether this person's screen may be
   * photographed, and an admin who switches that off is owed an upper
   * bound on how long a machine that never heard them keeps going
   * (docs/adr/0025-...). Told, not silent: capture disappearing without
   * explanation is the same opacity this product exists to avoid.
   */
  function capturePaused(): boolean {
    return authStore.load() !== null && offlineCache.captureTrustLapsed();
  }

  function captureAllowed(): boolean {
    const paused = capturePaused();
    // On the change only, and in both directions — saying it once and
    // never withdrawing it leaves the banner up for the rest of the
    // session after the connection comes back.
    if (paused !== capturePauseAnnounced) {
      capturePauseAnnounced = paused;
      mainWindow?.webContents.send("capture:paused", paused);
    }
    return !offlineCache.captureTrustExpired();
  }

  // Asked at startup, and after a renderer crash takes the banner with
  // it: `captureAllowed` only speaks on a change, so a fresh window needs
  // to be able to ask where things stand.
  ipcMain.handle("capture:pausedState", (): boolean => capturePaused());

  // The silent screen-capture choice is kept per screen setup
  // (screen-setup.ts), so whether to offer "Grant Access" changes when the
  // lid closes on a monitor or a monitor is plugged in. The renderer only
  // re-asks every 15 s otherwise, which left the banner up after the lid
  // opened again. Settled first: closing a lid passes through a screen or
  // two on its way, and the banner must follow where it lands.
  let screensChangedTimer: ReturnType<typeof setTimeout> | null = null;
  const announceScreensChanged = (): void => {
    if (screensChangedTimer) clearTimeout(screensChangedTimer);
    screensChangedTimer = setTimeout(() => {
      screensChangedTimer = null;
      mainWindow?.webContents.send("screens:changed");
    }, SCREENS_SETTLE_MS);
  };
  screen.on("display-added", announceScreensChanged);
  screen.on("display-removed", announceScreensChanged);
  screen.on("display-metrics-changed", announceScreensChanged);

  // On GNOME with fractional scaling (Ubuntu 26.04), a scale change while
  // Hi Day runs leaves its locked size drawn at the wrong scale: the window
  // is cut off and clicks miss. Re-applying the size for the current view
  // lines them up again. Electron's scaleFactor can stay 1 through such a
  // change, so this reacts to any screen change, not just a scale one.
  screen.on("display-added", applyWindowSize);
  screen.on("display-removed", applyWindowSize);
  screen.on("display-metrics-changed", applyWindowSize);

  // Started below, once the gates exist. Needed because nothing else
  // re-applies them while offline — see `CaptureTrustWatch`.
  const captureTrustWatch = new CaptureTrustWatch({
    allowed: captureAllowed,
    reapply: () => recomputeSampling(),
  });

  function recomputeSampling(): void {
    const mayCapture = captureAllowed();
    captureTrustWatch.applied(mayCapture);
    if (appUrlTracking !== "off" && timerRunning && mayCapture) {
      windowSampler.start();
    } else {
      windowSampler.stop();
      // Push out whatever's buffered immediately rather than waiting up to
      // DEFAULT_APP_EVENT_FLUSH_INTERVAL_MS — tracking just turned off, so
      // there's no reason to sit on a partial batch.
      void appEventUploader.flush();
    }

    // Rides neither app-capture setting — activity is not an app, a URL or
    // a window title — but does ride "Record activity".
    if (timerRunning && activityTrackingEnabled) {
      if (!activityTicker) {
        // Counting follows Record activity exactly: nothing is counted
        // unless a timer runs with it on.
        inputCounter.start();
        activityTicker = setInterval(() => void activitySampler.tick(), SEGMENT_MS);
      }
    } else if (activityTicker) {
      clearInterval(activityTicker);
      activityTicker = null;
      // Emit the part-finished period rather than discarding minutes that
      // were measured while recording was still on. The flush takes the
      // counts synchronously, before its first await, so stopping the hook
      // straight after loses none and can't race a timer restarted
      // meanwhile.
      const flushed = activitySampler.flush();
      inputCounter.stop();
      void flushed.then(() => activitySampleUploader.flush());
    }

    // Deliberately NOT gated on `activityTrackingEnabled`, and kept apart
    // from the sampler even though both want a running timer: this is
    // main's own reading of when input stopped, for the moment the machine
    // sleeps. Idle detection is not activity recording and must keep
    // working with Record activity off.
    if (timerRunning) {
      idleSampleTicker ??= setInterval(() => {
        void readIdleSeconds().then((seconds) => {
          lastIdleReading = { seconds, atMs: Date.now() };
        });
      }, IDLE_SAMPLE_INTERVAL_MS);
    } else if (idleSampleTicker) {
      clearInterval(idleSampleTicker);
      idleSampleTicker = null;
    }

    screenshotSampler.setIntervalMs(screenshotFrequencyMs);
    if (screenshotsEnabled && timerRunning && mayCapture) {
      screenshotSampler.start();
    } else {
      screenshotSampler.stop();
    }

    syncUrlCapture(mayCapture);
  }

  /**
   * URL capture's lifecycle is owned here rather than by the login
   * handlers, so that flipping "Track apps & URLs" takes effect on the
   * gate's next poll instead of only at the next sign-in. The service
   * handles timer state itself (`setTimerRunning`), so this decides only
   * whether it exists at all — including past the offline cutoff, like
   * the other capture.
   */
  function syncUrlCapture(mayCapture: boolean): void {
    const session = authStore.load();
    const wanted = urlCaptureWanted(appUrlTracking, session !== null, mayCapture);

    if (!wanted || !session) {
      stopUrlCapture();
      return;
    }
    if (urlCaptureService || urlCaptureUnavailable) return;

    try {
      startUrlCapture(
        session.deviceId,
        sessionOwner(session),
        buildUrlSessionUploadFn(
          apiClient,
          authStore,
          session.deviceToken,
          () => windowTrackingEnabled,
        ),
      );
    } catch (error) {
      // Its database could not be opened: no permission, or a disk it
      // cannot write to. This runs on every capture settings poll and, for
      // a returning session, before the window opens — throwing crashed
      // the app on every launch. URL capture
      // stays off until the next login; the file is left alone, since it
      // may hold sessions not yet sent.
      urlCaptureUnavailable = true;
      urlCaptureService = null;
      resolverOrchestrator?.stop();
      resolverOrchestrator = null;
      console.error("[url-capture] could not start; off until the next login:", error);
      return;
    }
    // Seeded, or a timer already running would go uncaptured until the
    // renderer next pushed a state change.
    setUrlCaptureTimerRunning(timerRunning);
  }

  /**
   * The server has already ended the running entry by this point, so
   * someone left looking at a stopped timer behind other windows would
   * carry on working believing it still ran — hence the push to the front
   * as well as the banner.
   */
  function announceAllowedApps(next: AllowedApps): void {
    if (next === allowedApps) return;
    const notice = allowedAppsNotice(next);
    mainWindow?.webContents.send("tracking:notice", notice);
    if (notice) {
      rememberAppStop("app_not_allowed", new Date(serverClock.nowMs()).toISOString(), null);
      alertTrackingStopped(notice);
    } else dismissTrackingAlert();
  }

  /** The desktop's notification shelf is what carries the unread badge on
   * our icon, so a read alert has to be taken back out of it. */
  function dismissTrackingAlert(): void {
    if (trackingAlertDwell) clearTimeout(trackingAlertDwell);
    trackingAlertDwell = null;
    mainWindow?.flashFrame(false);
    trackingNotification?.close();
    trackingNotification = null;
  }

  /**
   * Three escalating attempts, because a window manager is free to refuse
   * any of them: a desktop notification, which survives even when the app
   * may not take focus (the normal case on Linux, where focus-stealing
   * prevention ignores `focus()` from a background process); a brief
   * always-on-top pass, which is what actually raises the window when a
   * plain `show()` is ignored; and a flashing taskbar entry as the last
   * resort, cleared once the window is actually looked at.
   */
  /** showMainWindow already fights for the foreground; this adds a
   * flashing taskbar entry for the manager that refuses even that. */
  function raiseWindowInsistently(): void {
    showMainWindow();
    if (!mainWindow) return;

    mainWindow.flashFrame(true);

    // Deferred: raising the window above fires `focus` itself, and
    // dismissing in the same tick made the popup flash and vanish.
    if (trackingAlertDwell) clearTimeout(trackingAlertDwell);
    trackingAlertDwell = setTimeout(() => {
      trackingAlertDwell = null;
      mainWindow?.once("focus", dismissTrackingAlert);
    }, TRACKING_ALERT_DWELL_MS);
  }

  function alertTrackingStopped(body: string): void {
    // Only ever raised for a timer stopped *for* the person — a work time
    // limit, an app the organisation does not allow. The renderer shows it
    // in the window; it comes forward, but someone working elsewhere keeps
    // their keyboard focus.
    timerStoppedByAgent = true;
    void getAttention({ title: "Time tracking stopped", body }, false);
  }

  /** Ticks far more often than the interval, so a reminder lands close to
   * the minute it is due rather than up to an interval late. */
  const REMINDER_TICK_MS = 30_000;
  let reminderSettings: ReminderSettings | null | undefined = null;
  /** When this untracked stretch last got attention: the app starting, a
   * timer stopping, or the last reminder. */
  let untrackedSince = new Date();
  /**
   * Whether the agent ended the timer itself — an idle timeout, a sleep, a
   * day boundary, a limit the organisation set — rather than the person
   * pressing stop. The not-tracking reminder is for someone who forgot to
   * start their timer, so it stays quiet for a stop they did not make. Set
   * wherever a timer ends, cleared wherever one runs again; the handlers
   * below are the only places either happens.
   */
  let timerStoppedByAgent = false;

  function deliverReminder(
    settings: ReminderSettings,
    untrackedMinutes: number,
    signedOut: boolean,
  ): void {
    if (settings.delivery === "alert") {
      // The renderer composes the wording: only it knows how much was
      // tracked today, which decides what the reminder can honestly say.
      mainWindow?.webContents.send("tracking:reminder", {
        untrackedMinutes,
        signedOut,
        workingHoursPerDay: settings.workingHoursPerDay,
        // Why the timer stopped, when Hi Day stopped it — the reminder
        // leads with it rather than leaving the person to guess.
        lastStop: signedOut ? null : lastStopStore.load(),
      });
      raiseWindowInsistently();
      return;
    }

    if (!Notification.isSupported()) return;
    // One line, so the tray popup says the one thing that matters.
    trackingNotification?.close();
    trackingNotification = new Notification({
      title: "Not tracking time",
      body: signedOut
        ? "Open Hi Day and log in to start tracking."
        : notificationBody(lastStopStore.load()),
    });
    trackingNotification.on("click", showMainWindow);
    trackingNotification.show();
  }

  /** The tray popup's one line, with why when Hi Day stopped the timer. */
  function notificationBody(lastStop: ReturnType<typeof lastStopStore.load>): string {
    return lastStop
      ? `Hi Day stopped your timer: ${notificationReason(lastStop.reason)}. You're not tracking time.`
      : "You're not tracking time.";
  }

  async function reminderTick(): Promise<void> {
    // Signed out the poll reports nothing, so the last settings this
    // machine saw stand in — that is the morning someone needs telling.
    const signedOut = authStore.load() === null;
    const settings = signedOut
      ? cachedReminderSettings(app.getPath("userData"))
      : reminderSettings;

    const now = new Date();
    const idleSeconds = await readIdleSeconds();
    const due = shouldRemind({
      settings,
      now,
      isTracking: signedOut ? false : timerRunning,
      idleSeconds,
      since: untrackedSince,
      stoppedByAgent: timerStoppedByAgent,
      awaitingIdleAnswer: idleHoldStore.load() !== null,
    });
    if (!due || !settings) return;

    // Asked only once a reminder is otherwise due, so it costs one call per
    // reminder rather than one per tick. Signed out there is nobody to ask.
    if (!signedOut && (await hasTrackedFullWorkDayToday(settings))) {
      // Spent, not deferred: the day is full now and still will be in ten
      // minutes, so holding the slot would only fire the moment they log in.
      untrackedSince = now;
      return;
    }

    // Read again, as late as possible: the totals above are a network round
    // trip, and an idle timeout landing inside it would otherwise collect
    // this reminder on top of its question. The slot is not spent — the
    // nudge is still owed once that question is answered.
    if (idleHoldStore.load()) return;

    const untrackedMinutes = Math.round(
      (now.getTime() - untrackedSince.getTime()) / 60_000,
    );
    untrackedSince = now;
    deliverReminder(settings, untrackedMinutes, signedOut);
  }

  /**
   * Read from the same endpoint the window totals the day with, so the two
   * cannot disagree. A failed read reminds rather than staying silent: a
   * nudge too many beats a day of untracked time nobody was told about.
   */
  async function hasTrackedFullWorkDayToday(
    settings: ReminderSettings,
  ): Promise<boolean> {
    const now = new Date();
    const from = organisationDayStart(now).toISOString();

    const result = await callDeviceApi((token) =>
      apiClient.getCompletedTotals(token, from, now.toISOString()),
    );
    if (!result.ok) return false;

    return hasTrackedFullWorkDay(
      result.data.workedSeconds,
      settings.workingHoursPerDay,
    );
  }

  const screenshotsTurnedOn = new ScreenshotEnabledWatcher();
  const captureSettingsGate = new CaptureSettingsGate(
    authStore,
    apiClient,
    (settings) => {
      windowTrackingEnabled = settings.windowTrackingEnabled;
      const activityTrackingChanged =
        lastActivityTracking !== null &&
        lastActivityTracking !== settings.activityTrackingEnabled;
      lastActivityTracking = settings.activityTrackingEnabled;
      activityTrackingEnabled = settings.activityTrackingEnabled;
      appUrlTracking = settings.appUrlTracking;
      announceAllowedApps(settings.allowedApps);
      allowedApps = settings.allowedApps;
      // Nothing else tells them: they granted screen capture once, so the
      // OS never prompts again when an admin turns it back on.
      if (screenshotsTurnedOn.observe(settings.screenshotsEnabled)) {
        surfaceWindow({ reason: "screenshots-enabled" });
      }
      screenshotsEnabled = settings.screenshotsEnabled;
      screenshotFrequencyMs = settings.screenshotFrequencySeconds * 1000;
      reminderSettings = settings.reminders;
      // Only while signed in: the gate reports an all-off object with no
      // session, and caching that would erase the settings this is for.
      if (authStore.load() !== null) {
        cacheReminderSettings(app.getPath("userData"), settings.reminders);
        offlineCache.remember({ captureSettings: settings });
        // Where the dashboard is, straight from the deployment. Arrives
        // on every poll, so a packaged build has it without anyone having
        // to pair again, and a move to a new domain needs no release.
        if (settings.webAppUrl) {
          rememberWebAppUrl(app.getPath("userData"), settings.webAppUrl);
          refreshTrayMenu();
        }
      }
      recomputeSampling();

      // Samplers first, so either side of the boundary is already being
      // measured (or not) correctly before it is drawn.
      if (activityTrackingChanged && timerRunning) {
        void splitForActivityChange();
      }
    },
  );

  /**
   * The time either side of the change is now a different kind of time, so
   * the entry is split rather than left to describe both — the same thing
   * the day boundary does at midnight. Best-effort: a split that cannot be
   * made leaves the entry whole, which still reads correctly through the
   * coverage figures, so nothing is retried or surfaced.
   */
  async function splitForActivityChange(): Promise<void> {
    const session = authStore.load();
    if (!session) return;
    // `null` is "nothing to split" rather than a failure, so it never
    // reaches callDeviceApi's contact bookkeeping.
    const result = await pendingOps.splitRunning(
      session.deviceToken,
      apiClient,
    );
    if (result && !result.ok) {
      console.warn(
        "[activity] could not split the entry at the setting change:",
        result.message,
      );
    }
  }

  /**
   * Set once the upload-warning check exists (it is defined further down,
   * and the gate can report before then).
   */
  let afterTimerStateChange = (): void => {};
  const timerStatusGate = new TimerStatusGate(
    authStore,
    apiClient,
    (running) => {
      timerRunning = running;
      // A stop is when waiting data is worth mentioning, so check now
      // rather than on the next 15s tick; a start clears the warning.
      afterTimerStateChange();
      if (running) rememberTimerRan(app.getPath("userData"), localDay());
      // The tray's label follows the timer, whoever started it — the web
      // console and another device both reach this through the gate.
      trayTimerRunning = running;
      refreshTrayMenu();
      applyRecordingIndicator(running);
      // Restart the reminder clock on any change, so stopping for lunch
      // buys a full interval of quiet rather than a nudge seconds later.
      untrackedSince = new Date();
      // URL capture's own copy too: a service created while the server was
      // unreachable started out "stopped", and the renderer only pushes on
      // a change it saw itself — so this is what brings it back.
      setUrlCaptureTimerRunning(running);
      recomputeSampling();
    },
  );
  /**
   * What the agent knew when last running, applied before any poll can
   * answer. Launched with no connection, both gates would otherwise
   * begin at "off" and stay there.
   */
  /**
   * A timer still marked as running when the app starts means it did not
   * shut down: every ordinary quit, sleep and system shutdown pauses the
   * timer first (see the `before-quit` and `powerMonitor` handlers), and
   * pausing clears this. So what is left here is a crash or a power cut,
   * and the stretch between the last sign of life and now is time nobody
   * can account for — the app was not running to observe it.
   *
   * Read once, before any poll can overwrite it with the server's own
   * answer. What is done with it — kept, asked about, or ended where it
   * was last seen alive — is `recoveryActionFor`'s call.
   */
  const recoveredTimer = ((): RecoveredTimer | null => {
    const session = authStore.load();
    if (!session) return null;
    const state = offlineCache.readFor(session.deviceId);
    if (!state.runningEntry || !state.runningSeenAt) return null;
    return {
      startedAt: state.runningEntry.startedAt,
      lastSeenAt: state.runningSeenAt,
      projectId: state.runningEntry.projectId,
      taskId: state.runningEntry.taskId,
      reason: null,
      // Measured here rather than in the renderer, so both the auto-answer
      // below and the prompt agree on one reading of the clock.
      // `runningSeenAt` is on the server's clock, so now has to be too.
      silentForMs: Math.max(
        0,
        serverClock.nowMs() - new Date(state.runningSeenAt).getTime(),
      ),
    };
  })();

  const recoveryAction = recoveredTimer
    ? recoveryActionFor(recoveredTimer.silentForMs)
    : null;

  /**
   * A stop Hi Day made itself, still to be explained — once, at the next
   * chance the renderer has. An update restart left the entry open, so
   * crash recovery has already decided what happens to it: kept, asked
   * about in the update's words, or ended where it was last seen, which
   * is then said. A shutdown stopped it, and is said.
   */
  let appStopNotice: {
    reason: "update" | "shutdown" | "crash";
    at: string;
  } | null = null;
  const appStop = takeAppStop(app.getPath("userData"));
  if (appStop?.reason === "update" && recoveredTimer) {
    recoveredTimer.reason = "update";
    if (recoveryAction === "end") {
      appStopNotice = { reason: "update", at: recoveredTimer.lastSeenAt };
    }
  } else if (appStop?.reason === "shutdown" && !recoveredTimer) {
    appStopNotice = appStop;
  } else if (recoveredTimer && recoveryAction === "end") {
    // Too long after a crash to carry on: ended where Hi Day was last
    // seen alive, and said, rather than found later as a hole. A shutdown
    // whose stop never landed is still a shutdown.
    appStopNotice = {
      reason: appStop?.reason === "shutdown" ? "shutdown" : "crash",
      at: recoveredTimer.lastSeenAt,
    };
  }
  timerLog.write("relaunch", {
    appStop: appStop?.reason ?? null,
    appStopAt: appStop?.at ?? null,
    recovery: recoveryAction,
    silentForMs: recoveredTimer?.silentForMs ?? null,
  });

  /** Said once: the renderer asks at setup, and the answer is then spent. */
  ipcMain.handle(
    "tracking:appStopNotice",
    (): { reason: "update" | "shutdown" | "crash"; at: string } | null => {
      const notice = appStopNotice;
      appStopNotice = null;
      return notice;
    },
  );

  prepareUpdateRestart = (): void => {
    const running = pendingOps.current();
    const isRunning = Boolean(running && !running.pausedAt);
    timerLog.write("quit", {
      reason: "update",
      running: isRunning,
      entryId: running?.id,
    });
    if (!isRunning) return;
    keepTimerThroughQuit = true;
    // Fresh, so the gap crash recovery measures is the restart alone.
    offlineCache.touchRunning();
    rememberAppStopForRelaunch(app.getPath("userData"), {
      reason: "update",
      at: new Date().toISOString(),
    });
  };

  noteShutdown = (): void => {
    const running = pendingOps.current();
    const isRunning = Boolean(running && !running.pausedAt);
    timerLog.write("quit", {
      reason: "shutdown",
      running: isRunning,
      entryId: running?.id,
    });
    if (!isRunning) return;
    rememberAppStopForRelaunch(app.getPath("userData"), {
      reason: "shutdown",
      at: new Date().toISOString(),
    });
  };

  /** Null unless there is a question only the person can answer. */
  let awaitingRecoveryAnswer =
    recoveryAction === "ask" ? recoveredTimer : null;

  /**
   * Carries on after "yes, I was still working". Usually nothing. Past
   * the backend's half-hour grace the entry has already been closed at
   * the last heartbeat, so a stop dated now extends it to this moment —
   * the server only extends one it closed itself — and a fresh start
   * carries the same work forward. Two touching entries, the shape
   * `switch` already produces; reopening would need an endpoint that
   * does not exist.
   */
  const continueRecoveredTimer = async (
    recovered: RecoveredTimer,
  ): Promise<void> => {
    const current = await callDeviceApi((token) =>
      apiClient.getCurrentTimer(token),
    );
    const action = keepActionFor({
      answered: current.ok,
      running: current.ok && current.data.entry !== null,
    });
    if (action === "carry-on") return;

    await callDeviceApi((token) => pendingOps.stopAt(token, apiClient));
    await callDeviceApi((token) =>
      pendingOps.start(token, recovered.projectId, recovered.taskId, apiClient),
    );
    applyLocalTimerState();
  };

  /** Ends the recovered entry where the app was last known to be running. */
  const endRecoveredTimerAtLastSeen = async (
    lastSeenAt: string,
  ): Promise<void> => {
    awaitingRecoveryAnswer = null;
    const before = pendingOps.current();
    // The cause the launch notice names — an update restart or a shutdown
    // is not "closed unexpectedly" on the timesheet either.
    const reason = recoveredStopReason(appStop?.reason);
    const result = await callDeviceApi((token) =>
      pendingOps.stopAt(token, apiClient, lastSeenAt, reason),
    );
    if (result.ok) rememberAppStop(reason, lastSeenAt, before);
    rememberWorkFinishedOffline(result);
    void timerStatusGate.pollOnce();
  };

  // `keep` needs nothing done: the entry is already open and the gates
  // are primed from it below, so the clock simply carries on.
  if (recoveryAction === "end" && recoveredTimer) {
    void endRecoveredTimerAtLastSeen(recoveredTimer.lastSeenAt).catch(() => {});
  }

  /** What the renderer should ask about, if anything. */
  ipcMain.handle(
    "tracking:recoveredTimer",
    (): RecoveredTimer | null => awaitingRecoveryAnswer,
  );

  /**
   * `keep` leaves the entry running: the person says they were working
   * through, and the clock simply resumes. `discard` ends it at the last
   * sign of life. Either way nothing is invented — the only question is
   * who the unobserved minutes belong to, and only they can answer it.
   */
  ipcMain.handle(
    "tracking:answerRecoveredTimer",
    async (_event, keep: boolean): Promise<void> => {
      const pending = awaitingRecoveryAnswer;
      awaitingRecoveryAnswer = null;
      if (!pending) return;
      if (keep) {
        await continueRecoveredTimer(pending);
        return;
      }
      await endRecoveredTimerAtLastSeen(pending.lastSeenAt);
    },
  );

  function primeGatesFromCache(): void {
    const session = authStore.load();
    if (!session) return;
    const cached = offlineCache.readFor(session.deviceId);
    if (cached.captureSettings) captureSettingsGate.prime(cached.captureSettings);
    // Only the entry's existence: a paused entry is not running, same rule
    // the gate's own poll applies.
    if (cached.runningEntry && !cached.runningEntry.pausedAt) {
      pendingOps.remember(cached.runningEntry);
      timerStatusGate.prime(true);
    }
  }
  primeGatesFromCache();

  captureSettingsGate.start();
  timerStatusGate.holdWhile(() => pendingOps.hasPending());
  timerStatusGate.start();
  captureTrustWatch.start();
  setInterval(() => void reminderTick(), REMINDER_TICK_MS);

  // Set once a pairing request is started, cleared once it's claimed or
  // expires — the renderer's poll doesn't need to pass the code back on
  // every call, matching how it already doesn't pass the device token
  // back for tracking calls.
  let pendingPairingCode: string | null = null;

  /** The renderer asking for attention: a dialog behind other windows is
   * one nobody reads. Same escalation as the capture-settings alert. */
  // Nothing is decided here; the renderer owns all of it.
  toggleTimerFromTray = (): void => {
    // Deliberately not raised: the tray item is for someone who did not
    // want to come back to the window. It still has to exist to be told,
    // and creating one shows it — rare enough to live with.
    if (!mainWindow) showMainWindow();
    mainWindow?.webContents.send("tray:toggleTimer");
  };
  trackProjectFromTray = (projectId: string): void => {
    showMainWindow();
    mainWindow?.webContents.send("tray:trackProject", projectId);
  };
  // Through the window's own button, so it lands on the login view too.
  signOutFromTray = (): void => {
    showMainWindow();
    mainWindow?.webContents.send("tray:signOut");
  };
  trayAccount = () => {
    const session = authStore.load();
    if (!session) return { session: null, recentProjects: [] };
    const cached = offlineCache.read();
    return {
      session: {
        email: session.email,
        name: session.name,
        organisationName: session.organisationName,
      },
      // Off for the organisation means no Project to start a timer on.
      recentProjects:
        cached.projectsEnabled === false
          ? []
          : recentProjectsFor(recentProjectIds(session), cached.projects),
    };
  };

  ipcMain.handle("tracking:alert", (_event, body: string, reason?: unknown): void => {
    // A work-time limit: the server ended the entry, and the renderer
    // learned which limit from the status it reported.
    if (reason === "daily_limit" || reason === "weekly_limit") {
      rememberAppStop(reason, new Date(serverClock.nowMs()).toISOString(), null);
    }
    alertTrackingStopped(typeof body === "string" ? body : "");
  });

  /**
   * A prompt the renderer has put up in the window (idle Keep/Discard, a
   * blocked or stopped timer, a refused tray action, Projects switched).
   * It asks for attention instead of raising the window itself, so someone
   * busy in another app sees it come forward without losing their focus.
   */
  ipcMain.handle("window:surface", (_event, copy: unknown): void => {
    const { title, body } = (copy ?? {}) as { title?: unknown; body?: unknown };
    if (typeof title !== "string" || typeof body !== "string") return;
    void getAttention({ title, body }, false);
  });

  /**
   * What the tray's Start/Stop did, for someone who is not looking at the
   * window — the only sign of it otherwise is the menu's own label. Quiet
   * on purpose: no raise, no flashing taskbar, unlike `tracking:alert`.
   */
  ipcMain.handle("window:timerNotice", (_event, body: string): void => {
    if (!Notification.isSupported() || typeof body !== "string") return;
    timerNotification?.close();
    timerNotification = new Notification({ title: "Hi Day", body });
    timerNotification.on("click", showMainWindow);
    timerNotification.show();
  });

  ipcMain.handle("auth:status", (): AuthStatus => {
    const session = authStore.load();
    return session
      ? {
          loggedIn: true,
          email: session.email,
          name: session.name,
          organisationName: session.organisationName,
        }
      : { loggedIn: false };
  });

  ipcMain.handle(
    "auth:startPairing",
    async (): Promise<StartPairingIpcResult> => {
      const fingerprint = getOrCreateDeviceFingerprint(app.getPath("userData"));
      const result = await apiClient.startPairing({
        deviceFingerprint: fingerprint,
        platform: toDevicePlatform(process.platform),
        osVersion: osRelease(),
        hostname: osHostname(),
        appVersion: app.getVersion(),
      });

      if (!result.ok) {
        return { ok: false, message: result.message };
      }

      pendingPairingCode = result.code;
      // The same link tells us where the web app lives; the tray's
      // dashboard item has no other source for it.
      rememberWebAppUrl(app.getPath("userData"), result.approvalUrl);
      refreshTrayMenu();
      await shell.openExternal(result.approvalUrl);
      return { ok: true };
    },
  );

  ipcMain.handle("auth:pairingStatus", async (): Promise<PairingPollResult> => {
    if (!pendingPairingCode) {
      return { status: "expired" };
    }

    const result = await apiClient.pollPairing(pendingPairingCode);

    if (result.status === "approved") {
      pendingPairingCode = null;
      const newSession = {
        email: result.email,
        name: result.name,
        organisationName: result.organisationName,
        userId: result.userId,
        organisationId: result.organisationId,
        deviceId: result.deviceId,
        deviceToken: result.deviceToken,
      };
      authStore.save(newSession);
      // Anything still queued from an earlier login on this machine — left
      // by a remote sign-out, or by a logout that could not reach the
      // server — belongs to somebody else unless it is this person's own.
      // It would never be sent now, and is not this login's to keep.
      discardOtherOwnersData(sessionOwner(newSession));
      // Approval is the new "just logged in" moment — the password
      // handler these hung off no longer exists.
      startHeartbeat(apiClient, result.deviceToken);
      startSync();
      // Re-check both gates immediately rather than waiting for their own
      // poll intervals — a device that was logged out (and therefore not
      // tracking) should pick this up as soon as it's logged back in,
      // including resuming a timer that was already running server-side.
      // This also starts url-capture, which `recomputeSampling` owns now
      // that it depends on a setting.
      void captureSettingsGate.pollOnce();
      void timerStatusGate.pollOnce();
      refreshTrayMenu();
    } else if (result.status === "expired") {
      pendingPairingCode = null;
    }

    return result;
  });

  /**
   * The Server URL field on the login screen.
   *
   * Pre-login on purpose: it is the address the pairing flow will use, so
   * it has to be settable before anybody can sign in — which was the whole
   * problem with `DESKTOP_API_URL`, a variable a packaged app cannot see.
   */
  ipcMain.handle("server:get", () => serverUrlSetting!.state());

  ipcMain.handle("server:set", async (_event, url: unknown) =>
    serverUrlSetting!.save(typeof url === "string" ? url : ""),
  );

  ipcMain.handle("server:reset", () => serverUrlSetting!.reset());

  ipcMain.handle("auth:logout", async (): Promise<AuthStatus> => {
    const session = authStore.load();
    if (session) {
      // Pause BEFORE revoking the session — afterwards the token is dead
      // and the running entry could never be paused, leaving it to run
      // unattended until the next login noticed it.
      await pendingOps.pause(session.deviceToken, apiClient);
      // The last moment this person's token works, so the last chance to
      // send what they captured. Whatever doesn't make it is deleted below.
      await sendBacklogBeforeLogout();
      await apiClient.logout(session.deviceToken);
      authStore.clear();
      // Projects, settings and totals all belong to the session that just
      // ended — none of it is this machine's to keep, or to show whoever
      // signs in next.
      offlineCache.clear();
      idleHoldStore.clear();
      timerStoppedByAgent = false;
      lastStopStore.clear();
    }
    stopUrlCapture();
    stopHeartbeat();
    stopSync();
    // Whatever did not upload — offline, or a send that failed. On a
    // shared machine none of it may sit on disk for whoever logs in next.
    // The timer actions stay: see `discardEndedSessionCaptures`.
    discardEndedSessionCaptures();
    // No session left to poll against — both gates resolve to "off",
    // which stops the sampler if it was running.
    void captureSettingsGate.pollOnce();
    void timerStatusGate.pollOnce();
    refreshTrayMenu();
    return { loggedIn: false };
  });

  /**
   * Every tracking:* call goes through this. On an unauthorized response
   * (missing, expired, or admin-revoked session) the local session is
   * cleared and capture stopped immediately, so a remote sign-out takes
   * effect on the next poll rather than at the next restart.
   */
  async function callDeviceApi<T>(
    call: (deviceToken: string) => Promise<TrackingResult<T>>,
  ): Promise<TrackingResult<T>> {
    const session = authStore.load();
    if (!session) return NOT_LOGGED_IN;

    const changeMark = pendingOps.localChangeMark();
    const result = await call(session.deviceToken);
    if (result.ok) {
      // Only an answer that actually came from the server: this is what
      // the staleness of the cache, and the capture trust window, are
      // measured from, and the offline queue answers `ok` for actions it
      // merely wrote down. Counting those would have a device that has
      // been unreachable for a fortnight report itself as in touch every
      // time somebody pressed play.
      if (!result.fromCache) offlineCache.rememberContact();
      // Keeps the offline-pause fallback supplied with the live entry —
      // unless this device changed it while the request was out, or has
      // actions still waiting: then the answer is older than what the
      // device knows, and writing it back undid a stop (see `changedSince`).
      // A timer action through here writes the entry itself.
      const data = result.data as
        | { entry?: TimeEntry | null; startedAt?: string; endedAt?: string | null }
        | null;
      const current =
        !pendingOps.changedSince(changeMark) && !pendingOps.hasPending();
      if (current && data && "entry" in data) {
        pendingOps.remember(data.entry ?? null);
      } else if (current && data?.startedAt && !data.endedAt) {
        pendingOps.remember(data as TimeEntry);
      }
    }
    if (!result.ok && result.unauthorized) signOutLocally();
    return result;
  }

  /**
   * Drops the session this machine holds, without asking the server
   * anything — it has already said the session is gone. The renderer finds
   * out on its next poll, which is how a remote sign-out has always
   * surfaced.
   */
  function signOutLocally(): void {
    authStore.clear();
    // That session is over, and the signed-out reminder is about logging
    // back in rather than about any stop.
    timerStoppedByAgent = false;
    lastStopStore.clear();
    // None of it is this machine's to keep once the session is gone.
    offlineCache.clear();
    stopUrlCapture();
    stopHeartbeat();
    stopSync();
    // The token is dead, so no capture can be sent any more and none of it
    // may sit on a shared machine. The hours stay — see the function.
    discardEndedSessionCaptures();
  }

/**
   * A read the cache can answer when the server cannot. These used to
   * fail outright offline, and the renderer's setup stopped at the first
   * of them. `remember` runs on the way past, so the copy is the last
   * real answer; `recall` serves it only when nothing reached the server.
   * A 403 or a sign-out is an answer and is passed through.
   */
  async function cachedDeviceRead<T>(
    call: (deviceToken: string) => Promise<TrackingResult<T>>,
    remember: (data: T) => void,
    recall: () => T | null,
  ): Promise<TrackingResult<T>> {
    const result = await callDeviceApi(call);
    if (result.ok) {
      remember(result.data);
      return result;
    }
    if (!isTransportFailure(result)) return result;
    const cached = recall();
    return cached === null ? result : { ok: true, data: cached, fromCache: true };
  }

  // Exposed to the app-lifecycle hooks (quit/suspend/shutdown) so they can
  // pause rather than abandon a running timer. Pausing an entry that is
  // already paused, or when none is running, is a no-op the backend rejects
  // harmlessly — so callers never need to check first.
  pauseRunningTimer = async (reason: StopReason): Promise<void> => {
    const session = authStore.load();
    if (!session) return;
    // Written before the network, as the stop itself is: this runs as the
    // process or the machine goes away.
    const running = pendingOps.current();
    if (running && !running.pausedAt) {
      rememberAppStop(reason, new Date(serverClock.nowMs()).toISOString(), running);
    }
    // Durably: this runs while the OS is already shutting the machine
    // down, and a stop lost between asking the server and writing it down
    // leaves an entry open overnight. See `pauseDurably`.
    const result = await pendingOps.pauseDurably(
      session.deviceToken,
      apiClient,
      undefined,
      reason,
    );
    // So the day the machine comes back to still knows about the stretch
    // that ended as it went away.
    rememberWorkFinishedOffline(result);
  };

  // Sleep is idle time too, and idle time only stops the timer once it
  // reaches the timeout — so sleep stops nothing. It notes where input
  // stopped and leaves the entry running; waking decides, by how long the
  // person was away (src/main/sleep-hold.ts). Ending the entry here and
  // starting it again on wake lost the restart whenever the machine woke
  // offline. Should it never wake, the server ends the entry at the
  // device's last heartbeat, and the stop sent on the next wake corrects
  // that to where input stopped. With idle handling off there is no
  // timeout to measure against, so sleep still just pauses.
  let lastSleepMs: number | null = null;
  /**
   * When a sleep ended the timer outright, with no hold for waking to
   * settle — no idle policy cached yet. Said on waking, since nothing
   * else on that path would say it.
   */
  let stoppedForSleepAt: string | null = null;
  holdRunningTimerForSleep = (): void => {
    const nowMs = Date.now();
    if (isRepeatSignal(lastSleepMs, nowMs)) {
      timerLog.write("sleep-repeat-ignored");
      return;
    }
    lastSleepMs = nowMs;
    const session = authStore.load();
    const running = pendingOps.current();
    const policy = offlineCache.read().idlePolicy;
    timerLog.write("sleep", {
      running: Boolean(running && !running.pausedAt),
      entryId: running?.id,
      idleHandling: policy?.handling ?? null,
    });
    if (!session || !running || running.pausedAt || !policy) {
      // Only when there is a running timer for the sleep to end: marking a
      // sleep that stopped nothing would silence the next morning's nudge.
      if (running && !running.pausedAt) {
        timerStoppedByAgent = true;
        if (session) stoppedForSleepAt = new Date(nowMs).toISOString();
      }
      void pauseRunningTimer?.("sleep").catch((error: unknown) =>
        console.error("[timer] pause on suspend failed:", error),
      );
      return;
    }
    // Synchronous, so it is on disk before the machine is. On the server's
    // clock, as the renderer stamps its own holds: it can become a stop's
    // end time. With idle handling off, time without input still counts,
    // so a stop is dated at the sleep itself rather than where input ended.
    const heldFromMs =
      policy.handling === "off"
        ? nowMs
        : whenInputStopped(lastIdleReading, nowMs);
    idleHoldStore.save({
      projectId: running.projectId,
      taskId: running.taskId,
      idleStartedAt: new Date(serverClock.toServerMs(heldFromMs)).toISOString(),
      returnedAt: null,
      reason: "sleep",
      timerRunning: true,
    });
  };

  // Once at a time: a wake, the renderer reading the hold and a relaunch
  // can all arrive together, and two would send two stops.
  let settlingSleptTimer: Promise<void> | null = null;
  /**
   * Settles a timer left running across a sleep — on wake, and on the
   * first read of the hold after a relaunch, which is a wake too. Back
   * before the timeout the hold is simply dropped; past it the entry is
   * ended where input stopped, and the hold left for the renderer's prompt.
   * The stop goes first and the hold changes after, so a crash in between
   * repeats the stop (a no-op) rather than losing the question.
   */
  const settleSleptTimer = (returnedAt: string): Promise<void> => {
    settlingSleptTimer ??= (async () => {
      const stored = idleHoldStore.load();
      if (!stored?.timerRunning) return;
      const hold = idleHoldStore.markReturned(returnedAt) ?? stored;
      const action = sleepHoldOnWake(
        hold,
        offlineCache.read().idlePolicy,
        serverClock.nowMs(),
      );
      timerLog.write("wake", {
        action,
        idleStartedAt: hold.idleStartedAt,
        returnedAt: hold.returnedAt,
      });
      if (action === "carry-on") {
        idleHoldStore.clear();
        return;
      }
      if (action !== "stop") return;
      const session = authStore.load();
      if (session) {
        rememberAppStop("sleep", hold.idleStartedAt, hold);
        const result = await pendingOps.pauseDurably(
          session.deviceToken,
          apiClient,
          hold.idleStartedAt,
          "sleep",
        );
        if (result.ok) timerStoppedByAgent = true;
        timerLog.write("stopped-after-sleep", {
          entryId: result.ok ? result.data.id : undefined,
          endedAt: hold.idleStartedAt,
          queued: result.ok ? Boolean(result.fromCache) : undefined,
          message: result.ok ? undefined : result.message,
        });
        rememberWorkFinishedOffline(result);
      }
      idleHoldStore.save({ ...hold, timerRunning: false });
    })()
      .catch((error: unknown) => console.error("[timer] settling sleep failed:", error))
      .finally(() => {
        settlingSleptTimer = null;
      });
    return settlingSleptTimer;
  };
  let lastWakeMs: number | null = null;
  markIdleReturnedOnWake = (): void => {
    const nowMs = Date.now();
    if (isRepeatSignal(lastWakeMs, nowMs)) {
      timerLog.write("wake-repeat-ignored");
      return;
    }
    lastWakeMs = nowMs;
    if (stoppedForSleepAt) {
      mainWindow?.webContents.send("tracking:appStopped", {
        reason: "sleep",
        at: stoppedForSleepAt,
      });
      stoppedForSleepAt = null;
    }
    const wokeAt = new Date(serverClock.toServerMs(nowMs)).toISOString();
    void settleSleptTimer(wokeAt).then(() => {
      const hold = idleHoldStore.markReturned(wokeAt);
      if (hold) mainWindow?.webContents.send("idle:wake");
    });
  };

  // Offline pauses/starts are only real to the server once this lands, so
  // reading the timer settles them first.
  /** Everything still waiting to reach the server, as one number. */
  const unsentRecordCount = (): number =>
    offlineQueue.pendingCount() +
    pendingOps.load().length +
    (urlCaptureService?.unsentCount() ?? 0);

  /** When the quit dialog went up, so it cannot vanish as a flicker. */
  let quitProgressShownAt: number | null = null;
  /** When it will give up, shared so the countdown and the loop agree. */
  let quitDeadline = 0;

  /**
   * How long is left, in whole seconds. Counted from one deadline rather
   * than from the loop's own progress, so what the person sees ticking
   * down is the thing that actually decides when the app goes.
   */
  const sendQuitProgress = (remaining: number): void => {
    mainWindow?.webContents.send("sync:draining", {
      remaining,
      secondsLeft: Math.max(0, Math.ceil((quitDeadline - Date.now()) / 1000)),
    });
  };

  /**
   * Put up the moment Quit is pressed, before anything slow starts.
   *
   * Stopping the timer is a network call, so even a quit with an empty
   * queue leaves the window on screen for a moment with nothing
   * explaining why it has not gone — which reads as the app having hung.
   */
  beginQuitProgress = (): void => {
    quitProgressShownAt = Date.now();
    quitDeadline = Date.now() + QUIT_DRAIN_LIMIT_MS;
    showMainWindow();
    sendQuitProgress(unsentRecordCount());
  };

  /**
   * Holds the quit open while the queue drains, showing the count fall.
   * A number that is not moving says more than any wording, and Close
   * leaves whenever they like — nothing is lost either way, since the
   * data goes up on the next launch. Bounded by `QUIT_DRAIN_LIMIT_MS`:
   * the person is waiting on the app to go.
   */
  drainBeforeQuit = async (): Promise<void> => {
    let closed = false;
    const onClose = (): void => {
      closed = true;
    };
    ipcMain.once("sync:drainClosed", onClose);

    // On its own timer, not the loop's: an attempt against an
    // unreachable server takes the whole budget to fail, so a countdown
    // driven by the loop would sit on 5 and then vanish. What somebody is
    // watching has to keep moving even when nothing else is.
    let lastKnown = unsentRecordCount();
    const ticker = setInterval(() => sendQuitProgress(lastKnown), 1000);
    // Pressing Quit is asking for one last try, whatever wait a struggling
    // server set on the replay queue.
    pendingOps.retryNow();

    try {
      while (!closed && Date.now() < quitDeadline) {
        // Checked first, so a quit with nothing queued does no network
        // work at all and only pays the moment the dialog is up for.
        if (unsentRecordCount() === 0) break;
        await Promise.all([
          offlineQueue.flushAll().catch(() => {}),
          urlCaptureService?.drainOnce().catch(() => {}) ?? Promise.resolve(),
          flushPendingOps().catch(() => {}),
        ]);
        const remaining = unsentRecordCount();
        lastKnown = remaining;
        sendQuitProgress(remaining);
        if (remaining === 0) break;
        // Nothing left but a replay the server asked us to wait before
        // retrying. Spinning on it to the deadline holds the quit open for
        // no reason, and the ops go up on the next launch regardless.
        if (remaining === pendingOps.load().length && !pendingOps.isDue()) break;
        // Short, so the deadline buys as many real attempts as it can.
        await new Promise((resolve) => setTimeout(resolve, 250));
      }

      // Time is up with records still here. They are safe on disk and go up
      // on the next launch, which the person has to know to make happen —
      // so say so and wait for Close, instead of vanishing mid-count.
      // Bounded, so a quit nobody is watching (an update restart) still ends.
      if (!closed && unsentRecordCount() > 0) {
        clearInterval(ticker);
        mainWindow?.webContents.send("sync:draining", {
          remaining: unsentRecordCount(),
          secondsLeft: 0,
          leftForNextLaunch: true,
        });
        await new Promise<void>((resolve) => {
          const done = (): void => {
            clearTimeout(timeout);
            ipcMain.removeListener("sync:drainClosed", done);
            resolve();
          };
          const timeout = setTimeout(done, QUIT_LEFT_NOTICE_MAX_MS);
          ipcMain.on("sync:drainClosed", done);
        });
      }
    } finally {
      clearInterval(ticker);
      ipcMain.removeListener("sync:drainClosed", onClose);
      // A dialog that appears and disappears inside a frame reads as a
      // glitch rather than as the app doing something, so the quickest
      // quit still shows it long enough to have been deliberate.
      const shownFor = Date.now() - (quitProgressShownAt ?? Date.now());
      if (shownFor < QUIT_PROGRESS_MIN_VISIBLE_MS) {
        await new Promise((resolve) =>
          setTimeout(resolve, QUIT_PROGRESS_MIN_VISIBLE_MS - shownFor),
        );
      }
      mainWindow?.webContents.send("sync:draining", null);
    }
  };

  /** What the renderer was last told about data waiting to go up, or null. */
  let backlogAnnounced: string | null = null;

  /**
   * Tells the person when tracked data has stopped going up — but only
   * once the timer has stopped (see `shouldWarnAboutBacklog`). While it
   * runs, the calm "Can't reach Hi Day — retrying" line is all there is.
   * On the same 15s tick as the op replay, and straight away when the
   * timer stops; announced on a change, including a change in the count.
   * Shown in the app only: it never brings the window forward.
   */
  const checkSyncBacklog = (): void => {
    const warn =
      authStore.load() !== null &&
      shouldWarnAboutBacklog({
        hasUnsent:
          pendingOps.hasPending() ||
          offlineQueue.hasUnsent() ||
          urlCaptureService?.hasUnsent() === true,
        silentForMs: offlineCache.silentForMs(),
        timerRunning,
      });
    const message = warn ? backlogMessage(unsentRecordCount()) : null;
    if (message === backlogAnnounced) return;
    backlogAnnounced = message;
    mainWindow?.webContents.send("sync:backlog", message);
  };
  afterTimerStateChange = checkSyncBacklog;

  // Asked at startup and after a renderer crash, since the event above
  // only fires on a change.
  ipcMain.handle("sync:backlogState", (): string | null => backlogAnnounced);

  /**
   * When the organisation's day began. The server counts every day from
   * this — the midnight split, the limits, the clock it hands back — so
   * the agent must too, however the machine's own clock is set. Falls back
   * to the machine's midnight until a poll has said otherwise.
   */
  const organisationDayStart = (now = new Date()): Date =>
    startOfDay(now, offlineCache.read().idlePolicy?.timezone);

  const flushPendingOps = async (): Promise<void> => {
    const session = authStore.load();
    if (!session) return;
    // Refusals reach the person through `pendingOps.onRefused`.
    const { settled, signedOut } = await pendingOps.flush(
      session.deviceToken,
      apiClient,
    );
    // This loop is the one caller that does not go through
    // `callDeviceApi`, so without this a remotely revoked session is
    // retried here every fifteen seconds and nothing ever says so.
    if (signedOut) {
      signOutLocally();
      refreshTrayMenu();
    }
    if (settled) void timerStatusGate.pollOnce();
    checkSyncBacklog();
  };
  setInterval(() => {
    // Liveness first, and independent of whether anything can be reached:
    // this is what crash recovery measures its gap from, and leaving it
    // to the server's answers made an outage indistinguishable from a
    // crash (see `OfflineCache.touchRunning`).
    offlineCache.touchRunning();
    void flushPendingOps().catch(() => {});
  }, 15_000);

  /**
   * Applies what this app just did, then asks the server to confirm.
   *
   * `pollOnce` holds its last value when the server cannot answer, which
   * is right for a poll and wrong straight after this app's own start:
   * the gate kept "not running", so the tray read "not tracking" and —
   * since `timerRunning` gates `recomputeSampling` — window tracking,
   * screenshots and URL capture all stayed off behind a running timer.
   * Priming first and polling after lets the server still win.
   */
  /**
   * Keeps the day's totals honest across the machine being switched off.
   *
   * A stretch finished while the server was unreachable is only in the
   * queue, so nothing has reported it and the cached totals do not know
   * about it. That is invisible within a session — the renderer keeps its
   * own tally — and very visible after a restart, where the day would
   * come back as though the work had never happened. Only `fromCache`
   * results: anything the server answered is already in its own figures.
   */
  const rememberWorkFinishedOffline = (
    result: TrackingResult<TimeEntry>,
  ): void => {
    if (!result.ok || !result.fromCache) return;
    const entry = result.data;
    if (!entry?.endedAt) return;
    const seconds =
      Math.round(
        (Date.parse(entry.endedAt) - Date.parse(entry.startedAt)) / 1000,
      ) - (entry.pausedSeconds ?? 0);
    offlineCache.addWorkedSeconds(entry.projectId, seconds);
  };

  const applyLocalTimerState = (): void => {
    const current = pendingOps.current();
    timerStatusGate.prime(current !== null && !current.pausedAt);
    void timerStatusGate.pollOnce();
  };

  ipcMain.handle("tracking:projectsSetting", () =>
    cachedDeviceRead(
      (token) => apiClient.getProjectsSetting(token),
      ({ projectsEnabled }) => {
        offlineCache.remember({ projectsEnabled });
        refreshTrayMenu();
      },
      () => {
        const enabled = offlineCache.read().projectsEnabled;
        return enabled === null ? null : { projectsEnabled: enabled };
      },
    ),
  );

  ipcMain.handle("tracking:listProjects", () =>
    cachedDeviceRead(
      (token) => apiClient.listProjects(token),
      (projects) => {
        offlineCache.remember({ projects });
        // The names under "Recent projects" come from this list.
        refreshTrayMenu();
      },
      () => offlineCache.read().projects,
    ),
  );

  ipcMain.handle("tracking:listTasks", (_event, projectId: string) =>
    cachedDeviceRead(
      (token) => apiClient.listTasks(token, projectId),
      ({ tasks }) => offlineCache.rememberTasks(projectId, tasks),
      () => {
        const tasks = offlineCache.read().tasks[projectId];
        return tasks ? { tasks } : null;
      },
    ),
  );

  // Remembering the Project on the way through means the renderer never has
  // to manage it: whatever the timer last actually started against is what a
  // later play resumes to.
  ipcMain.handle(
    "tracking:start",
    async (
      _event,
      projectId: string | null,
      taskId: string | null,
      startedAt?: string,
      /** Set only by the idle prompt's Keep — see renderer's restartAfterIdle. */
      idleSeconds?: number,
    ) => {
      const result = await callDeviceApi((token) =>
        pendingOps.start(
          token,
          projectId,
          taskId,
          apiClient,
          startedAt,
          idleSeconds,
        ),
      );
      if (result.ok && projectId !== null) {
        authStore.rememberProject(projectId, taskId);
      }
      // Tracking again: whatever stopped the last timer is settled, and
      // the next stop speaks for itself.
      if (result.ok) {
        timerStoppedByAgent = false;
        lastStopStore.clear();
      }
      // Instant local feedback for window tracking rather than waiting on
      // TimerStatusGate's poll; the periodic poll still covers a timer
      // started or stopped elsewhere.
      applyLocalTimerState();
      return result;
    },
  );

  ipcMain.handle(
    "tracking:switch",
    async (_event, projectId: string | null, taskId: string | null) => {
      const result = await callDeviceApi((token) =>
        pendingOps.switchTo(token, projectId, taskId, apiClient),
      );
      if (result.ok && projectId !== null) {
        authStore.rememberProject(projectId, taskId);
      }
      if (result.ok) {
        timerStoppedByAgent = false;
        lastStopStore.clear();
      }
      applyLocalTimerState();
      return result;
    },
  );

  ipcMain.handle("tracking:lastProject", (): LastProject | null => {
    const session = authStore.load();
    if (!session?.lastProjectId) return null;
    return {
      projectId: session.lastProjectId,
      taskId: session.lastTaskId ?? null,
    };
  });

  // Through the queue, not straight at the server: an idle discard with
  // no connection used to fail outright, leaving the timer running
  // through exactly the stretch it was meant to cut off.
  ipcMain.handle("tracking:stop", async (_event, endedAt?: string, reason?: unknown) => {
    // Never the stop button: the renderer only reaches for this at the
    // idle timeout, on an auto-subtract, and at a day boundary.
    timerStoppedByAgent = true;
    await flushPendingOps();
    const why: StopReason | undefined = reason === "idle" ? "idle" : undefined;
    const before = pendingOps.current();
    const result = await callDeviceApi((token) =>
      pendingOps.stopAt(token, apiClient, endedAt, why),
    );
    if (result.ok && why === "idle") {
      const at = endedAt ?? new Date(serverClock.nowMs()).toISOString();
      const idleMinutes = Math.max(
        1,
        Math.round((serverClock.nowMs() - Date.parse(at)) / 60_000),
      );
      rememberAppStop("idle", at, before, idleMinutes);
    }
    // `callDeviceApi` only remembers an entry that is still open, so a
    // stop leaves the last running one behind it — which would then read
    // as still running below.
    if (result.ok) pendingOps.remember(null);
    rememberWorkFinishedOffline(result);
    applyLocalTimerState();
    return result;
  });

  /**
   * Offline this answers from the cache rather than failing, which is
   * what lets the clock keep ticking instead of resetting to nothing.
   * `workedSeconds` is carried forward from when it was last heard, plus
   * the time the entry has been running since — the honest projection of
   * a figure nobody can confirm, rather than a zero that is simply wrong.
   */
  ipcMain.handle("tracking:status", async () => {
    const fromLocal = (): CurrentTimer => {
      const entry = offlineCache.read().runningEntry;
      return {
        entry,
        // The server's clock as last known, not this machine's: the
        // renderer takes its offset from this, and offline it used to
        // drop to zero and stamp idle times with the raw clock again.
        now: serverClock.nowIso(),
        workedSeconds: offlineCache.projectedWorkedSeconds(entry),
      };
    };
    // Not the server's word while this device's own actions are still
    // waiting to reach it — see `readTimerStatus`.
    const result = await readTimerStatus({
      settleQueue: flushPendingOps,
      hasPending: () => pendingOps.hasPending(),
      fromLocal,
      fromServer: () =>
        cachedDeviceRead(
          (token) => apiClient.getCurrentTimer(token),
          (current) =>
            offlineCache.remember({
              workedSeconds: current.workedSeconds ?? null,
              workedSecondsAt: new Date().toISOString(),
            }),
          fromLocal,
        ),
    });
    return result.ok
      ? {
          ...result,
          data: {
            ...result.data,
            dayStartsAt: organisationDayStart().toISOString(),
          },
        }
      : result;
  });

  ipcMain.handle("tracking:pause", async () => {
    // The stop button, in the window or the tray. Pausing ends the entry,
    // so this is what "the person stopped tracking" looks like.
    timerStoppedByAgent = false;
    lastStopStore.clear();
    const result = await callDeviceApi((token) =>
      pendingOps.pause(token, apiClient),
    );
    rememberWorkFinishedOffline(result);
    // Instant local feedback rather than waiting on TimerStatusGate's poll —
    // capture must stop as soon as the person pauses, not up to 15s later.
    applyLocalTimerState();
    return result;
  });

  ipcMain.handle("tracking:resume", async () => {
    const result = await callDeviceApi((token) => apiClient.resumeTimer(token));
    if (result.ok) {
      timerStoppedByAgent = false;
      lastStopStore.clear();
    }
    void timerStatusGate.pollOnce();
    return result;
  });

  // Nothing to cache: this lists entries so the renderer can fold in time
  // added elsewhere, and offline there is nowhere else. An empty list is
  // the true answer — "nothing new" — and lets the totals read below,
  // which is where the day's figure actually comes from.
  ipcMain.handle(
    "tracking:entriesBetween",
    (_event, from: string, to: string) =>
      cachedDeviceRead(
        (token) => apiClient.listEntriesBetween(token, from, to),
        () => {},
        () => [],
      ),
  );

  /**
   * The day's totals, stamped with the day they belong to. Opening the
   * app with no connection shows the time already tracked rather than
   * zero — and on a new morning shows nothing rather than yesterday's,
   * since `todayTotals` withholds a stamp that is not today's.
   */
  ipcMain.handle(
    "tracking:completedTotals",
    (_event, from: string, to: string) =>
      cachedDeviceRead(
        (token) => apiClient.getCompletedTotals(token, from, to),
        (totals) => offlineCache.rememberToday(totals),
        () => offlineCache.todayTotals(),
      ),
  );

  /**
   * Today's totals as last saved on this machine, for Today to show the
   * moment the app opens while the server's figure is on its way. Null on
   * a new day, and after sign-out, which clears the cache.
   */
  ipcMain.handle("tracking:savedTodayTotals", () => offlineCache.todayTotals());

  /**
   * Whether this launch should start the timer by itself. Asked by the
   * renderer once setup has settled and again when the machine wakes,
   * because starting a timer is its job and there must not be a second way
   * to do it. The occasion — this day, this power-on — is spent as the
   * decision is taken rather than once a timer is running; see
   * `decideAutoStart`.
   */
  ipcMain.handle("tracking:autoStartDue", (): boolean => {
    const userDataDir = app.getPath("userData");
    const boot = bootIdentity();
    const today = localDay();
    const decision = decideAutoStart({
      enabled: autoStartTimerEnabled(userDataDir),
      boot,
      lastAutoStartedBoot: lastAutoStartedBoot(userDataDir),
      today,
      lastAutoStartedDay: lastAutoStartedDay(userDataDir),
      signedIn: authStore.load() !== null,
      // The remembered entry as well as the gate's answer: with no
      // connection the gate has nothing to report, and a machine still
      // finding its network must not start a second timer.
      timerRunning: timerRunning || pendingOps.current() !== null,
      awaitingIdleAnswer: idleHoldStore.load() !== null,
      awaitingRecoveredAnswer: recoveredTimer !== null,
      timerRanToday: lastTimerRunDay(userDataDir) === today,
    });
    timerLog.write("auto-start", {
      decision,
      boot,
      lastAutoStartedBoot: lastAutoStartedBoot(userDataDir),
      today,
      lastAutoStartedDay: lastAutoStartedDay(userDataDir),
      lastTimerRunDay: lastTimerRunDay(userDataDir),
    });
    if (decision !== "wait") rememberAutoStarted(userDataDir, boot, today);
    return decision === "start";
  });

  // Cached like the rest, and for a sharper reason: with no policy the
  // renderer's idle check gives up entirely, so an offline machine left
  // running overnight records the whole night.
  ipcMain.handle("tracking:idlePolicy", () =>
    cachedDeviceRead(
      (token) => apiClient.getIdlePolicy(token),
      (idlePolicy) => offlineCache.remember({ idlePolicy }),
      () => offlineCache.read().idlePolicy,
    ),
  );

  ipcMain.handle(
    "tracking:permissionStatus",
    async (): Promise<TrackingResult<CapturePermissionStatus>> => {
      const session = authStore.load();
      if (!session) return NOT_LOGGED_IN;

      // Reads the value CaptureSettingsGate already polls and keeps current
      // (see recomputeSampling above) rather than issuing a second, redundant
      // GET /device/capture-settings on every renderer status check.
      const platform = toDevicePlatform(process.platform);
      // Counting keystrokes and clicks needs Accessibility on macOS whenever
      // activity is recorded — not only for Firefox, like the URL case.
      const inputCountsNeedAccess =
        platform === "macos" &&
        activityTrackingEnabled &&
        !systemPreferences.isTrustedAccessibilityClient(false);
      // For the screens connected now — the silent grant is per screen setup.
      const silentGrant =
        platform === "linux" && isWaylandSession()
          ? await waylandSilentCapture.hasGrant()
          : false;

      return {
        ok: true,
        data: {
          windowTrackingEnabled,
          appUrlTracking,
          screenshotsEnabled,
          platform,
          // Non-prompting status check — never triggers a native prompt on
          // its own (unlike @paymoapp/active-window's `requestPermissions()`
          // or the portal's own `interactive: true` call, both of which must
          // only ever fire from an explicit "Grant Access" click below).
          // macOS reads the real OS permission; Linux/Wayland reads our own
          // record of the one-time portal grant (see
          // setup-state's markWaylandScreenshotGranted) since the portal
          // itself has no query-only "check without asking" API the way
          // macOS's getMediaAccessStatus does.
          screenRecordingGranted:
            platform === "macos"
              ? systemPreferences.getMediaAccessStatus("screen") === "granted"
              : platform === "linux" && isWaylandSession()
                ? silentGrant || isWaylandScreenshotGranted()
                : true,
          // Granted, but through the loud path — `screenRecordingGranted`
          // alone cannot say so. Only reported where the silent grant can
          // actually be obtained; otherwise there is nothing to offer.
          waylandCaptureIsNoisy:
            platform === "linux" &&
            isWaylandSession() &&
            !silentGrant &&
            isWaylandScreenshotGranted() &&
            (await waylandSilentCapture.canBeGranted()),
          waylandUnsupported: isWaylandSession(),
          // Non-prompting, like the check above: `false` means "tell me", never
          // "ask the user". Only Firefox needs Accessibility, so without it
          // installed there's nothing to ask for.
          accessibilityGranted:
            platform === "macos"
              ? systemPreferences.isTrustedAccessibilityClient(false) ||
                !(await isFirefoxInstalled())
              : true,
          inputCountsNeedAccess,
          accessibilityGuidance: inputCountsNeedAccess
            ? INPUT_COUNTS_COPY.deniedGuidance
            : ACCESSIBILITY_COPY.deniedGuidance,
        },
      };
    },
  );

  // Triggers the native macOS Screen Recording prompt, or (on Linux/Wayland)
  // the portal's one-time interactive Screenshot grant — never called
  // except from this handler, itself only ever invoked by an explicit
  // "Grant Access" click in the renderer. Neither platform re-shows its own
  // prompt on a later silent call, so this must never fire automatically
  // (e.g. on launch) — see screenshot-portal.ts and ScreenshotSampler's
  // `isWaylandScreenshotGranted` gate.
  ipcMain.handle(
    "tracking:requestScreenRecordingAccess",
    async (): Promise<void> => {
      if (process.platform === "darwin") {
        loadActiveWindowModule()?.requestPermissions();
        return;
      }
      if (process.platform === "linux" && isWaylandSession()) {
        // The silent ScreenCast grant first (one picker, then no sound or
        // flash on any tick); the Screenshot portal's grant only where that
        // isn't possible. A dismissed picker is an answer, not a reason to
        // follow it with a second dialog.
        const silent = await waylandSilentCapture.grant();
        if (silent.kind === "cancelled") return;
        if (silent.kind === "granted") {
          screenshotUploader.upload({
            buffer: silent.buffer,
            capturedAt: new Date().toISOString(),
          });
          return;
        }
        const buffer = await captureScreenViaPortal(true);
        if (!buffer) return;
        markWaylandScreenshotGranted(app.getPath("userData"));
        // The grant call itself already captured a real screenshot —
        // upload it instead of discarding it, same shape as any other
        // tick's sample.
        screenshotUploader.upload({
          buffer,
          capturedAt: new Date().toISOString(),
        });
      }
    },
  );

  // Fallback for when macOS won't re-show the native prompt (already
  // asked/denied before) — opens the Screen Recording pane directly so the
  // person can grant it themselves.
  // One handler for every privacy pane. Accessibility has no native prompt the
  // way Automation does, so opening System Settings is all the app can offer —
  // and the screen-recording banner needs the same thing, differing only in
  // which pane. Links come from permission-copy.ts rather than being repeated.
  ipcMain.handle(
    "tracking:openPrivacySettings",
    async (_event, pane: SettingsPane): Promise<void> => {
      if (process.platform === "darwin") {
        await shell.openExternal(SETTINGS_DEEP_LINKS[pane]);
      }
    },
  );

  // Prefers GNOME's D-Bus reading — powerMonitor only works under X11.
  ipcMain.handle("idle:seconds", async () => {
    const gnomeMs = await gnomeIdleMonitor?.getIdleMilliseconds();
    const seconds =
      gnomeMs !== null && gnomeMs !== undefined
        ? Math.floor(gnomeMs / 1000)
        : powerMonitor.getSystemIdleTime();
    lastIdleReading = { seconds, atMs: Date.now() };
    return seconds;
  });

  // Settled first: a hold still marking a running timer is main's to
  // decide, and after a relaunch this read is the first sign of a wake.
  ipcMain.handle("idle:hold", async (): Promise<IdleHold | null> => {
    await settleSleptTimer(serverClock.nowIso());
    return idleHoldStore.load();
  });
  ipcMain.handle("idle:setHold", (_event, hold: IdleHold): void => idleHoldStore.save(hold));
  ipcMain.handle("idle:markReturned", (_event, at: string): IdleHold | null =>
    idleHoldStore.markReturned(at),
  );
  ipcMain.handle("idle:clearHold", (): void => idleHoldStore.clear());

  // Fire-and-forget push, not invoke/handle — this is the only signal the
  // main process needs about timer state that it can't get from powerMonitor
  // itself. The renderer is still the authoritative poller of
  // /device/time-entries/current; this just mirrors what it already knows.
  ipcMain.on("urlCapture:timerStateChanged", (_event, running: boolean) => {
    setUrlCaptureTimerRunning(running);
  });

  // A returning, already-logged-in user skips the login form (see
  // auth:status above) — they need the heartbeat and sync loop too, not
  // just a fresh login. Url-capture comes from the settings gate's own
  // first poll, which `captureSettingsGate.start()` already fired.
  const existingSession = authStore.load();
  if (existingSession) {
    startHeartbeat(apiClient, existingSession.deviceToken);
    startSync();
  }
  // Manual fallback: on a platform startAutoUpdater can't silently update
  // (an ad-hoc macOS test build, a .deb install) this just checks GitHub and
  // lets the person open the releases page themselves when there's
  // something newer. Also covers a transient auto-update failure on
  // any platform, since the renderer falls back to this whenever
  // update:autoStatus isn't reporting an active download.
  ipcMain.handle(
    "update:status",
    (): Promise<UpdateCheckResult> => checkForUpdate(app.getVersion()),
  );

  ipcMain.handle("update:openReleasesPage", async (): Promise<void> => {
    await shell.openExternal(RELEASES_PAGE_URL);
  });

  ipcMain.handle(
    "update:autoStatus",
    (): AutoUpdateState => getAutoUpdateState(),
  );

  ipcMain.handle("update:restart", (): void => {
    isQuitting = true;
    prepareUpdateRestart?.();
    restartToApplyUpdate();
  });

  ipcMain.handle("window:minimise", (): void => {
    mainWindow?.minimize();
  });

  // The idle prompt needs an answer even if the window was closed to the tray.
  ipcMain.handle("window:show", (): void => {
    showMainWindow();
  });

  ipcMain.handle("window:close", (): void => {
    handleCloseRequest();
  });

  ipcMain.handle(
    "window:answerClose",
    (_event, action: unknown, remember: unknown): void => {
      if (action !== "minimize" && action !== "quit") return; // cancelled
      if (remember === true) {
        rememberCloseAction(app.getPath("userData"), action);
        refreshTrayMenu();
      }
      applyCloseAction(action);
    },
  );

  ipcMain.handle(
    "window:setMode",
    (_event, mode: WindowMode, centre?: boolean): void => {
      setWindowMode(mode, centre === true);
    },
  );

  ipcMain.handle(
    "setup:browserRestartPrompt",
    (): BrowserRestartPrompt =>
      browserRestartPrompt({
        platform: process.platform,
        findBrowsers: () => browsersOpenBeforeActivation,
        log: (line) => console.log(line),
      }),
  );

  ipcMain.handle("setup:continueFromBrowserRestart", async (): Promise<void> => {
    // Exactly what the screen named, not the live set: a browser opened since
    // this launch started from the activated entry and has its launcher
    // binding, so restarting it would cost its tabs and fix nothing. One
    // closed in the meantime has no process left to signal, and `restart`
    // skips it rather than opening it on the person's behalf.
    const named = browsersOpenBeforeActivation.restartable;

    // Spent before the restart, not after: the person has given their answer,
    // and a browser that refuses to die must not buy them the same screen
    // again. Only this launch's set is cleared — a later sweep that orphans
    // windows afresh fills it again and earns its own screen.
    browsersOpenBeforeActivation = {
      restartable: [],
      manual: [],
      warnings: [],
    };

    if (process.platform !== "linux") return;

    const service = new BrowserRestartService({
      logger: (line) => console.log(line),
    });
    await service.restart(named);
  });
}

/**
 * Launcher overrides are written at app startup, not at timer start, so
 * every browser opened afterwards is tracked with no user step.
 *
 * Best-effort: an already-open browser keeps its empty tree until next
 * launched, and a failed write is logged rather than thrown — losing URL
 * capture must never stop time tracking.
 */
/**
 * The browsers that were open when this launch shadowed the launchers,
 * captured before the sweep writes anything.
 *
 * The first-run screen offers exactly these. Re-reading the live set when
 * Continue is pressed would also catch browsers opened since, which started
 * from the activated entry — already tracked, already bound to their
 * launcher, and so with nothing but their tabs to lose from a restart.
 */
let browsersOpenBeforeActivation: BlindBrowserReport = {
  restartable: [],
  manual: [],
  warnings: [],
};

function activateBrowsersOnLinux(): void {
  if (process.platform !== "linux") return;

  // Read before the sweep, and in a try of its own: the moment an override
  // lands, every window these processes own has lost its launcher binding,
  // and nothing started after that point is one of the orphans. Kept separate
  // because a scan that throws must cost the restart screen and nothing more
  // — folding it in with the sweep below would let a failed /proc read stop
  // the overrides being written at all, which is URL capture itself.
  let openBeforeSweep: BlindBrowserReport = {
    restartable: [],
    manual: [],
    warnings: [],
  };
  try {
    openBeforeSweep = new BrowserRestartService({
      logger: (line) => console.log(line),
    }).findRunning();
  } catch (error) {
    console.log(`[activation] could not list open browsers: ${String(error)}`);
  }

  try {
    const report = applyBrowserActivation({ scope: "user" });

    // A created override — rather than an unchanged or rewritten one — is
    // what a fresh install looks like, since uninstall takes them with it.
    // The browsers open right now have just been orphaned and have never
    // been offered the restart that reseats them, whatever a previous
    // install on this machine recorded. Every later launch leaves the set
    // empty, which is what holds the screen to one appearance.
    browsersOpenBeforeActivation = browsersOrphanedBySweep(
      openBeforeSweep,
      report.outcomes,
    );
    const activated = report.outcomes.filter((outcome) => outcome.activated);
    console.log(
      `[activation] ${activated.length}/${report.outcomes.length} browser launchers activated in ${report.targetDirectory}`,
    );
    for (const failed of report.outcomes.filter(
      (outcome) => !outcome.activated,
    )) {
      console.log(
        `[activation] could not activate ${failed.fileName}: ${failed.reason}`,
      );
    }
  } catch (error) {
    console.log(`[activation] skipped: ${String(error)}`);
  }
}

/** What the web console's "Open Hi Day" button navigates to once a device
 * is linked. The app is already running by then, so the link's job is
 * raising its window. */
const DEEP_LINK_SCHEME = "hiday";

/**
 * Covers Windows, whose registry entries nothing else writes — macOS and
 * Linux are registered at package time by electron-builder's `protocols:`.
 * Unpackaged, Electron is the registered binary rather than Hi Day, so the
 * script path goes too or the launch resolves to a bare Electron.
 */
function registerDeepLinkScheme(): void {
  if (!app.isPackaged) {
    const entryScript = process.argv[1];
    if (entryScript === undefined) return;
    app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME, process.execPath, [
      resolve(entryScript),
    ]);
    return;
  }

  app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME);

  // Best-effort and deliberately swallowed: this runs before the window
  // and every capture loop, so a read-only home directory or a missing
  // update-desktop-database must cost the person a deep link, never their
  // tracking.
  try {
    const directory = registerAppImageSchemeHandler(DEEP_LINK_SCHEME);
    if (directory === null) return;
    // Without re-indexing, the entry sits there unread until something
    // else happens to rebuild the cache.
    execFile("update-desktop-database", [directory], (error) => {
      if (error) console.log(`[deep-link] re-index skipped: ${error.message}`);
    });
  } catch (error) {
    console.log(`[deep-link] registration skipped: ${String(error)}`);
  }
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  // A deep link reaches Windows and Linux as a fresh launch, which this
  // already turns into "raise the window we have".
  app.on("second-instance", reopenMainWindow);
  // macOS delivers it to the running instance, possibly before ready.
  app.on("open-url", (event) => {
    event.preventDefault();
    reopenMainWindow();
  });

  // Windows groups a running window with the taskbar shortcut that shares
  // its AppUserModelID. Without it (always the case under `pnpm dev`) a
  // pinned Hi Day and the running one show as two icons. Matches the
  // installer's appId (electron-builder.yml).
  if (process.platform === "win32") app.setAppUserModelId("io.hiday.app");

  void app.whenReady().then(async () => {
    // The debug overrides are gated on `isPackagedBuild`, which can't ask
    // Electron (see tuning.ts). Should the two ever disagree, say so.
    if (isPackagedBuild() !== app.isPackaged) {
      console.warn(
        `[tuning] isPackagedBuild()=${isPackagedBuild()} but app.isPackaged=${app.isPackaged}`,
      );
    }
    activateBrowsersOnLinux();
    syncAutoLaunch();
    await registerIpcHandlers();
    const delayMs = startupWindowDelayMs();
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    createWindow();
    // Only now may a second launch act on the window; before this there is
    // nothing to raise and anything that built one would be duplicating it.
    startupComplete = true;
    createTray();
    startAutoUpdater((line) => console.log(line));
    // Last, and never awaited: claiming a URL scheme is the least
    // important thing this app does, and nothing above it should wait on
    // or be reachable by it.
    registerDeepLinkScheme();

    app.on("activate", reopenMainWindow);
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });

  // A renderer crash (OOM, a GPU crash, a native module segfaulting inside
  // it) kills the window but never touches this process's own state — the
  // offline queue, url-capture, and the capture-settings/timer-status gates
  // all keep running in the main process throughout. Recreating the window
  // is enough to recover visibly; nothing here needs replaying. Excludes
  // 'clean-exit', which covers an intentional close (e.g. window.destroy()
  // during before-quit), not a crash.
  app.on("render-process-gone", (_event, _webContents, details) => {
    console.error(
      `[renderer] gone: ${details.reason} (exit code ${details.exitCode})`,
    );
    if (details.reason === "clean-exit") return;
    mainWindow?.destroy();
    mainWindow = null;
    createWindow();
  });

  // GPU/utility process crashes — Electron already recovers the GPU process
  // on its own; this is here purely so a crash there shows up in the logs
  // instead of vanishing silently.
  app.on("child-process-gone", (_event, details) => {
    console.error(`[child-process] gone: ${details.type} ${details.reason}`);
  });

  // Quitting ends the running timer rather than leaving it open. Pausing is
  // what does that now — an entry is one unbroken span, so pause closes it —
  // and the elapsed time survives in the finished entry rather than in an
  // entry still open at midnight for the day-boundary split to carve up.
  // The call is over the network, so the first quit is deferred until it
  // settles and then re-issued; `quitPauseComplete` makes that re-issue a
  // plain quit instead of looping.
  app.on("before-quit", (event) => {
    isQuitting = true;
    if (!quitPauseComplete && pauseRunningTimer) {
      event.preventDefault();
      if (!keepTimerThroughQuit) {
        writeTimerLog("quit", {
          reason: quittingForPowerEvent ? "power" : "user",
        });
      }
      // Before anything slow, so there is never a stretch where the
      // window is still up with nothing saying why.
      if (!quittingForPowerEvent) beginQuitProgress?.();
      // An update restart leaves the entry open for crash recovery to
      // carry on at relaunch — see `keepTimerThroughQuit`.
      const pause = keepTimerThroughQuit
        ? Promise.resolve()
        : pauseRunningTimer(quittingForPowerEvent ? "shutdown" : "app_quit");
      void pause
        .catch((error: unknown) =>
          console.error("[timer] pause on quit failed:", error),
        )
        // Only once the timer is stopped: its own stop is one of the
        // records being counted, and draining before it would quit with
        // the very thing this waits for still unwritten.
        .then(async () => {
          if (quittingForPowerEvent || !drainBeforeQuit) return;
          await drainBeforeQuit().catch((error: unknown) =>
            console.error("[sync] drain on quit failed:", error),
          );
        })
        .finally(() => {
          quitPauseComplete = true;
          stopUrlCapture();
          stopHeartbeat();
          stopSync();
          app.quit();
        });
      return;
    }
    stopUrlCapture();
    stopHeartbeat();
    stopSync();
  });

  // Suspend and shutdown get the same treatment. There is no way to hold
  // the OS back while an HTTP call completes, so this is best-effort: it
  // usually lands, and when it does not the entry simply stays running and
  // the next launch reconciles it. Never stop() here — that would end the
  // entry and lose the ability to resume it.
  const pauseForPowerEvent = (label: "suspend" | "shutdown"): void => {
    void pauseRunningTimer?.(label === "suspend" ? "sleep" : "shutdown").catch((error: unknown) =>
      console.error(`[timer] pause on ${label} failed:`, error),
    );
  };
  powerMonitor.on("suspend", () => {
    if (holdRunningTimerForSleep) holdRunningTimerForSleep();
    else pauseForPowerEvent("suspend");
  });
  powerMonitor.on("resume", () => markIdleReturnedOnWake?.());
  powerMonitor.on("shutdown", () => {
    isQuitting = true;
    quittingForPowerEvent = true;
    noteShutdown?.();
    pauseForPowerEvent("shutdown");
  });

  // Logging out, and most graceful shutdowns, send SIGTERM rather than
  // anything Electron reports as a quit — without this the process dies with
  // the timer still running. Routed through app.quit() so it takes the same
  // pause-then-exit path as closing the window.
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      // Whatever sent this is waiting on the process, not on a dialog.
      quittingForPowerEvent = true;
      app.quit();
    });
  }
}

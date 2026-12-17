import {
  awaySeconds,
  decideOnReturn,
  discardStartedAt,
  idleStoppedAt,
  keepStartedAt,
} from "./idle-hold.js";
import { reminderMessage } from "./reminder-message.js";
import { appStopMessage, recoveredTimerCopy } from "./app-stop.js";
import { offersKeepFromReminder, stopReasonMessage } from "./stop-reason.js";
import { refusedTimeNotice } from "./refused-time-notice.js";

export {};

const STATUS_POLL_INTERVAL_MS = 15_000;
/** Just the Projects on/off setting, so an admin's switch shows up promptly. */
const PROJECTS_SETTING_POLL_INTERVAL_MS = 1_000;
/**
 * How often the day's totals are reconciled against the server, to catch
 * time added elsewhere. Below the status poll, so in practice every poll
 * reconciles and added time lands within one.
 */
const TODAY_MERGE_INTERVAL_MS = 5_000;
const IDLE_POLL_INTERVAL_MS = 10_000;
const IDLE_POLICY_REFRESH_MS = 60_000;
const PAIRING_POLL_INTERVAL_MS = 3_000;
const PAIRING_POLL_MAX_ATTEMPTS = 210;
const DEFAULT_PAIRING_MESSAGE =
  "Sign in from your browser to link this device.";
const SCREEN_RECORDING_POLL_INTERVAL_MS = 2_500;
const SCREEN_RECORDING_POLL_TIMEOUT_MS = 30_000;

function show(viewId: string): void {
  for (const el of document.querySelectorAll<HTMLElement>(
    "#setup-view, #loading-view, #login-view, #status-view",
  )) {
    el.hidden = el.id !== viewId;
  }
  // The account menu and the compact bar only mean something signed in.
  document.getElementById("profile")!.hidden = viewId !== "status-view";
  if (viewId !== "status-view") setCompact(false);
}

// --- Window chrome: frameless title bar and the compact bar -------------

const fullView = document.getElementById("full-view")!;
const compactView = document.getElementById("compact-view")!;
const miniView = document.getElementById("mini-view")!;

type WindowMode = "full" | "compact" | "mini";
let windowMode: WindowMode = "full";

function setMode(mode: WindowMode, centre = false): void {
  if (mode === windowMode) return;
  windowMode = mode;
  fullView.hidden = mode !== "full";
  compactView.hidden = mode !== "compact";
  miniView.hidden = mode !== "mini";
  document.body.classList.toggle("is-mini", mode === "mini");
  void window.api.windowControls.setMode(mode, centre);
}

function setCompact(compact: boolean): void {
  setMode(compact ? "compact" : "full");
}

document.getElementById("minimise-button")!.addEventListener("click", () => {
  void window.api.windowControls.minimise();
});
document.getElementById("close-button")!.addEventListener("click", () => {
  void window.api.windowControls.close();
});

// --- Close prompt: minimise to the tray, or quit ------------------------

const closePrompt = document.getElementById("close-prompt")!;
const closePromptRemember = document.getElementById(
  "close-prompt-remember",
) as HTMLInputElement;
const closePromptMinimise = document.getElementById(
  "close-prompt-minimise",
) as HTMLButtonElement;

function answerClose(action: "minimize" | "quit" | null): void {
  closePrompt.hidden = true;
  void window.api.windowControls.answerClose(
    action,
    action !== null && closePromptRemember.checked,
  );
}

window.api.windowControls.onCloseRequested(() => {
  if (!closePrompt.hidden) return; // already asking
  // The compact bar is too short to hold the prompt.
  setCompact(false);
  closePromptRemember.checked = false;
  closePrompt.hidden = false;
  closePromptMinimise.focus();
});
closePromptMinimise.addEventListener("click", () => answerClose("minimize"));
document
  .getElementById("close-prompt-quit")!
  .addEventListener("click", () => answerClose("quit"));
document
  .getElementById("close-prompt-cancel")!
  .addEventListener("click", () => answerClose(null));
closePrompt.addEventListener("click", (event) => {
  if (event.target === closePrompt) answerClose(null); // backdrop
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !closePrompt.hidden) answerClose(null);
});
document.getElementById("compact-button")!.addEventListener("click", () => {
  setCompact(true);
});
// Straight to the square; the bar keeps its own shrink button for
// whoever arrives there first.
document.getElementById("mini-button")!.addEventListener("click", () => {
  setMode("mini");
});
document.getElementById("expand-button")!.addEventListener("click", () => {
  setCompact(false);
});

document.getElementById("compact-shrink")!.addEventListener("click", () => {
  setMode("mini");
});
document.getElementById("mini-expand")!.addEventListener("click", () => {
  setMode("compact");
});

const userAvatar = document.getElementById("user-avatar") as HTMLButtonElement;
const profileMenu = document.getElementById("profile-menu")!;
const profileSignedInAsEl = document.getElementById("profile-signed-in-as")!;
const profileEmailEl = document.getElementById("profile-email")!;

function hideProfileMenu(): void {
  profileMenu.hidden = true;
  userAvatar.setAttribute("aria-expanded", "false");
}

userAvatar.addEventListener("click", () => {
  const willShow = profileMenu.hidden;
  profileMenu.hidden = !willShow;
  userAvatar.setAttribute("aria-expanded", String(willShow));
});

document.addEventListener("click", (event) => {
  if (profileMenu.hidden) return;
  if (
    event.target instanceof Node &&
    (userAvatar.contains(event.target) || profileMenu.contains(event.target))
  ) {
    return;
  }
  hideProfileMenu();
});

function showLoggedIn(
  organisationName: string,
  email?: string,
  name?: string,
): void {
  document.getElementById("organisation-name")!.textContent = organisationName;
  userAvatar.textContent = email ? email.trim().charAt(0).toUpperCase() : "";
  profileSignedInAsEl.textContent = `Signed in as ${name ?? email ?? ""}`;
  profileEmailEl.textContent = email ?? "";
  // First name only — "Hi, Rinon." — falling back when the account has no name.
  const firstName = name?.trim().split(/\s+/)[0];
  greetingEl.textContent = firstName ? `Hi, ${firstName}.` : "Hi there.";
  hideProfileMenu();

  show("status-view");
  void initTracking();
}

const pairingStatusEl = document.getElementById("pairing-status")!;
const pairingErrorEl = document.getElementById("pairing-error")!;
const loginButton = document.getElementById(
  "login-button",
) as HTMLButtonElement;

let pairingPollHandle: ReturnType<typeof setInterval> | null = null;
let pairingPollAttempts = 0;

function stopPairingPoll(): void {
  if (pairingPollHandle) clearInterval(pairingPollHandle);
  pairingPollHandle = null;
  pairingPollAttempts = 0;
}

function showLoginView(errorMessage?: string): void {
  // Signing out is more than a view swap. Cleared first so the re-render
  // below empties the list rather than redrawing the old user's projects.
  projects = [];
  projectsLoaded = false;
  idlePolicy = null;
  lastTrackedProjectId = null;
  pendingTaskChoice = null;
  // Stops the clock, tells main to stop url-capture, and clears the row
  // highlight — otherwise the timer keeps counting behind the login screen.
  setRunning(null);
  // After the stop, which folds the live entry into the totals.
  todaySecondsByProject = new Map();
  todayWorkedBaselineSeconds = null;
  todayTotalsLoaded = false;
  clearTrackingError();
  timerDisplay.hidden = true;
  projectSearch.value = "";
  lastSyncedAt = null;
  syncFailing = false;
  hideProfileMenu();

  pairingErrorEl.hidden = !errorMessage;
  pairingErrorEl.textContent = errorMessage ?? "";
  pairingStatusEl.textContent = DEFAULT_PAIRING_MESSAGE;
  loginButton.disabled = false;
  loginButton.textContent = "Log in";
  show("login-view");
  stopPolling();
  stopPairingPoll();
  cancelTrackingRetry();
}

const AUTO_UPDATE_POLL_INTERVAL_MS = 10_000;

const surfaceBannerEl = document.getElementById("surface-banner")!;
const surfaceMessageEl = document.getElementById("surface-message")!;
const updateBannerEl = document.getElementById("update-banner")!;
const updateMessageEl = document.getElementById("update-message")!;
const updateButtonEl = document.getElementById(
  "update-button",
) as HTMLButtonElement;

let updateButtonMode: "view" | "restart" = "view";
let currentUpdateKey: string | null = null;
let updateDismissedForKey: string | null = null;

function showUpdateBanner(
  message: string,
  buttonMode: "view" | "restart",
  key: string,
): void {
  currentUpdateKey = key;
  if (updateDismissedForKey === key) return;
  updateMessageEl.textContent = message;
  updateButtonMode = buttonMode;
  updateButtonEl.hidden = false;
  updateButtonEl.textContent =
    buttonMode === "restart" ? "Restart now" : "View update";
  updateBannerEl.hidden = false;
}

/** The manual fallback: unsigned macOS, a non-AppImage Linux install, or a transient auto-update failure all land here. */
async function checkForUpdate(): Promise<void> {
  const result = await window.api.update.status();
  if (!result.updateAvailable) {
    updateBannerEl.hidden = true;
    return;
  }

  showUpdateBanner(
    result.latestVersion
      ? `Version ${result.latestVersion} is available.`
      : "A new version is available.",
    "view",
    `manual:${result.latestVersion ?? ""}`,
  );
}

async function refreshUpdateBanner(): Promise<void> {
  const auto = await window.api.update.autoStatus();

  if (auto.phase === "downloading") {
    const progress =
      auto.progressPercent !== undefined ? ` (${auto.progressPercent}%)` : "";
    showUpdateBanner(
      auto.latestVersion
        ? `Downloading version ${auto.latestVersion}${progress}…`
        : `Downloading update${progress}…`,
      "view",
      `downloading:${auto.latestVersion ?? ""}`,
    );
    updateButtonEl.hidden = true; // nothing to click while it's still in flight
    return;
  }

  if (auto.phase === "downloaded") {
    showUpdateBanner(
      auto.latestVersion
        ? `Version ${auto.latestVersion} downloaded — restart to apply.`
        : "Update downloaded — restart to apply.",
      "restart",
      `downloaded:${auto.latestVersion ?? ""}`,
    );
    return;
  }

  // idle/checking/unsupported — nothing silent is happening, so fall back
  // to the manual GitHub check every platform has always had.
  await checkForUpdate();
}

updateButtonEl.addEventListener("click", () => {
  if (updateButtonMode === "restart") {
    void window.api.update.restart();
    return;
  }
  void window.api.update.openReleasesPage();
});

// The window came forward on its own — say why, in the window itself, so
// it never just appears. Full view because the compact bar and the 68px
// square have nowhere to put a sentence.
window.api.windowControls.onSurfaced((copy) => {
  surfaceMessageEl.textContent = copy.body;
  surfaceBannerEl.hidden = false;
  setMode("full", true);
});

document.getElementById("surface-dismiss")!.addEventListener("click", () => {
  surfaceBannerEl.hidden = true;
});

document.getElementById("update-dismiss")!.addEventListener("click", () => {
  updateBannerEl.hidden = true;
  updateDismissedForKey = currentUpdateKey;
});

const setupMessage = document.getElementById("setup-message")!;
const setupManual = document.getElementById("setup-manual")!;
const setupWarning = document.getElementById("setup-warning")!;
const setupContinueButton = document.getElementById(
  "setup-continue-button",
) as HTMLButtonElement;

/** "Chrome", "Chrome and Firefox", "Chrome, Edge and Firefox". */
function listOf(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/**
 * A browser open before the agent wrote its launcher overrides needs
 * restarting for two reasons: it has no accessibility tree, so its URLs go
 * unrecorded; and the desktop lost the link between its windows and its
 * launcher when the override replaced the entry underneath them, so its dock
 * icon stops showing it as running and clicking that icon opens a new window
 * instead of raising the open one. The second outlasts the first — it applies
 * even to a browser that was already tracked — which is why the screen says
 * so rather than leaving it to be discovered.
 *
 * Asked once, before the login view, and never again on this install — the
 * main process decides that, since it owns the record. Returns false when
 * there was nothing to ask, so the caller carries on to the normal views.
 */
async function showBrowserRestartSetup(): Promise<boolean> {
  let prompt: BrowserRestartPrompt;
  try {
    prompt = await window.api.setup.browserRestartPrompt();
  } catch {
    return false;
  }
  if (!prompt.show) return false;

  const manualNames = prompt.manual.map((entry) => entry.name);
  const named = [...prompt.names, ...manualNames];
  setupMessage.textContent =
    `${listOf(named)} ${named.length > 1 ? "need" : "needs"} restarting once ` +
    `before website tracking can start.` +
    // Only promised for the ones Continue can actually relaunch.
    (prompt.names.length > 0
      ? ` Continue restarts ${prompt.names.length > 1 ? "them" : "it"} — save ` +
        `anything unsaved first.`
      : "");

  // Said plainly rather than left to the person to notice: the button above
  // will not touch these, so the screen has to say who does.
  setupManual.textContent =
    manualNames.length > 0
      ? `${listOf(manualNames)} ${manualNames.length > 1 ? "need" : "needs"} ` +
        `restarting by hand — Continue cannot do ${manualNames.length > 1 ? "those" : "that"} one.`
      : "";
  setupManual.hidden = manualNames.length === 0;

  // One line only: a sentence per browser turned this into a wall of text.
  setupWarning.textContent = prompt.warnings[0] ?? "";
  setupWarning.hidden = prompt.warnings.length === 0;

  show("setup-view");
  return true;
}

function startApp(): void {
  void refreshUpdateBanner();
  setInterval(() => void refreshUpdateBanner(), AUTO_UPDATE_POLL_INTERVAL_MS);

  void window.api
    .getStatus()
    .then((status) => {
      if (status.loggedIn && status.organisationName) {
        showLoggedIn(status.organisationName, status.email, status.name);
      } else {
        showLoginView();
      }
    })

    .catch(() => showLoginView("Could not read this device's session."));
}

setupContinueButton.addEventListener("click", () => {
  void window.api.setup.continueFromBrowserRestart();
  startApp();
});

async function init(): Promise<void> {
  if (await showBrowserRestartSetup()) return;
  startApp();
}

async function pollPairing(): Promise<void> {
  pairingPollAttempts += 1;
  const result = await window.api.auth.pairingStatus();

  if (result.status === "approved") {
    stopPairingPoll();
    showLoggedIn(result.organisationName, result.email, result.name);
    return;
  }

  if (result.status === "error") {
    stopPairingPoll();
    showLoginView(result.message);
    return;
  }

  if (
    result.status === "expired" ||
    pairingPollAttempts >= PAIRING_POLL_MAX_ATTEMPTS
  ) {
    stopPairingPoll();
    showLoginView('That login link expired. Click "Log in" to try again.');
    return;
  }

  // status === 'pending' — keep waiting.
}

/* --- Which Hi Day server this agent talks to -------------------------- */

const serverDetails = document.getElementById(
  "server-details",
) as HTMLDetailsElement;
const serverSummary = document.getElementById("server-summary")!;
const serverInput = document.getElementById("server-input") as HTMLInputElement;
const serverErrorEl = document.getElementById("server-error")!;
const serverNoteEl = document.getElementById("server-note")!;
const serverSaveButton = document.getElementById(
  "server-save",
) as HTMLButtonElement;
const serverResetButton = document.getElementById(
  "server-reset",
) as HTMLButtonElement;

function renderServerState(state: ServerUrlState): void {
  serverInput.value = state.url;
  serverInput.disabled = !state.canEdit;
  serverSaveButton.disabled = !state.canEdit;
  // Nothing to reset to when already on the default.
  serverResetButton.hidden = state.isDefault || !state.canEdit;

  // The summary carries the host, so somebody pointed at the wrong server
  // can see it without opening the section.
  // Named for the only people it is for. On Hi Day Cloud this is the one
  // control on the screen nobody should touch, so it says so rather than
  // reading as a setting somebody might be missing.
  serverSummary.textContent = state.isDefault
    ? "Self-hosted? Change server"
    : `Server: ${hostOf(state.url)}`;

  if (!state.canEdit) {
    serverNoteEl.textContent =
      "Set by DESKTOP_API_URL in this environment, so it cannot be changed here.";
    serverNoteEl.hidden = false;
  } else {
    serverNoteEl.hidden = true;
  }
}

/** Just the host, for the collapsed summary. Falls back to the whole URL. */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

async function loadServerState(): Promise<void> {
  renderServerState(await window.api.server.get());
}

serverSaveButton.addEventListener("click", () => {
  void (async () => {
    serverSaveButton.disabled = true;
    serverErrorEl.hidden = true;
    serverNoteEl.textContent = "Checking that server…";
    serverNoteEl.hidden = false;

    const result = await window.api.server.set(serverInput.value);

    serverNoteEl.hidden = true;
    if (!result.ok) {
      serverErrorEl.textContent = result.message ?? "Could not save that address.";
      serverErrorEl.hidden = false;
      serverSaveButton.disabled = false;
      return;
    }

    await loadServerState();
    serverNoteEl.textContent = "Saved. You can log in now.";
    serverNoteEl.hidden = false;
    // Any existing pairing attempt was against the old server.
    stopPairingPoll();
    showLoginView();
  })();
});

serverResetButton.addEventListener("click", () => {
  void (async () => {
    serverErrorEl.hidden = true;
    renderServerState(await window.api.server.reset());
    stopPairingPoll();
    showLoginView();
  })();
});

// Opened on its own where this install is pointed somewhere custom, so a
// person who has changed it sees what it is without hunting.
void (async () => {
  const state = await window.api.server.get();
  renderServerState(state);
  if (!state.isDefault) serverDetails.open = true;
})();

loginButton.addEventListener("click", () => {
  void (async () => {
    loginButton.disabled = true;
    pairingErrorEl.hidden = true;
    pairingStatusEl.textContent = "Opening your browser…";

    const result = await window.api.auth.startPairing();
    if (!result.ok) {
      showLoginView(result.message ?? "Could not start login.");
      return;
    }

    pairingStatusEl.textContent = "Waiting for you to approve in your browser…";
    stopPairingPoll();
    pairingPollHandle = setInterval(
      () => void pollPairing(),
      PAIRING_POLL_INTERVAL_MS,
    );
  })();
});

document.getElementById("logout-button")!.addEventListener("click", () => {
  void window.api.logout().then(() => showLoginView());
});

// --- Time tracking -----------------------------------------------------

const searchSection = document.getElementById("search-section")!;
const projectsSection = document.getElementById("projects-section")!;
const projectList = document.getElementById("project-list") as HTMLUListElement;
const projectListEmpty = document.getElementById("project-list-empty")!;
const projectListLoading = document.getElementById("project-list-loading")!;
const projectCountEl = document.getElementById("project-count")!;
const projectSearch = document.getElementById(
  "project-search",
) as HTMLInputElement;
const greetingEl = document.getElementById("greeting")!;
const timerCard = document.getElementById("timer-card")!;
const timerStateEl = document.getElementById("timer-state")!;
const timerStateLabelEl = document.getElementById("timer-state-label")!;
const syncStatusEl = document.getElementById("sync-status")!;
const syncStatusLabelEl = document.getElementById("sync-status-label")!;
const compactProjectNameEl = document.getElementById("compact-project-name")!;
const compactTimerEl = document.getElementById("compact-timer")!;
const compactTimerToggle = document.getElementById(
  "compact-timer-toggle",
) as HTMLButtonElement;
const compactTimerTogglePath = document.getElementById(
  "compact-timer-toggle-path",
) as unknown as Element;
const miniTimerEl = document.getElementById("mini-timer")!;
const miniTimerToggle = document.getElementById(
  "mini-timer-toggle",
) as HTMLButtonElement;
const miniTimerTogglePath = document.getElementById(
  "mini-timer-toggle-path",
) as unknown as Element;
const currentTaskLabelEl = document.getElementById("current-task-label")!;
const timerDisplay = document.getElementById("timer-display")!;
const trackingError = document.getElementById("tracking-error")!;
const trackingNotice = document.getElementById("tracking-notice")!;
const timerToggle = document.getElementById(
  "timer-toggle",
) as HTMLButtonElement;
// Typed as Element, not HTMLElement: these are SVG nodes, which do not
// carry the HTML-only `hidden` property — toggleAttribute works on both.
const timerTogglePath = document.getElementById(
  "timer-toggle-path",
) as unknown as Element;
const switchButton = document.getElementById(
  "switch-button",
) as HTMLButtonElement;
const idlePrompt = document.getElementById("idle-prompt")!;
const reminderBanner = document.getElementById("reminder-banner")!;
const reminderBannerMessage = document.getElementById(
  "reminder-banner-message",
)!;
const reminderStartButton = document.getElementById("reminder-start-button")!;
const reminderKeepButton = document.getElementById(
  "reminder-keep-button",
) as HTMLButtonElement;
/** The idle stop "I was working, keep that time" would take back, while offered. */
let reminderKeepStop: {
  at: string;
  projectId: string | null;
  taskId: string | null;
} | null = null;
const reminderDismissButton = document.getElementById(
  "reminder-dismiss-button",
)!;
const projectsChangeBanner = document.getElementById("projects-change-banner")!;
const projectsChangeTitle = document.getElementById("projects-change-title")!;
const projectsChangeMessage = document.getElementById(
  "projects-change-message",
)!;
const projectsChangeOkButton = document.getElementById(
  "projects-change-ok-button",
)!;
const idleBannerMessage = document.getElementById("idle-banner-message")!;
const idleError = document.getElementById("idle-error")!;
const idleKeepButton = document.getElementById(
  "idle-keep-button",
) as HTMLButtonElement;
const idleDiscardButton = document.getElementById(
  "idle-discard-button",
) as HTMLButtonElement;
const idleDurationEl = document.getElementById("idle-duration")!;
const idleSinceEl = document.getElementById("idle-since")!;
const idleAssignToggle = document.getElementById(
  "idle-assign-toggle",
) as HTMLButtonElement;
const idleAssignList = document.getElementById(
  "idle-assign-list",
) as HTMLUListElement;
const idleNotice = document.getElementById("idle-notice")!;
const stoppedNotice = document.getElementById("stopped-notice")!;
const stoppedNoticeMessage = document.getElementById("stopped-notice-message")!;
document.getElementById("stopped-notice-dismiss")!.addEventListener("click", () => {
  stoppedNotice.hidden = true;
});
const todayTotalEl = document.getElementById("today-total")!;
const todayStat = document.getElementById("today-stat")!;
const timerStats = document.getElementById("timer-stats")!;
const trackingProjectNameEl = document.getElementById("tracking-project-name")!;
const taskTrigger = document.getElementById(
  "task-trigger",
) as HTMLButtonElement;
const taskPanel = document.getElementById("task-panel")!;
const taskPanelProject = document.getElementById("task-panel-project")!;
const taskPanelClose = document.getElementById(
  "task-panel-close",
) as HTMLButtonElement;
const taskSearch = document.getElementById("task-search") as HTMLInputElement;
const taskPanelList = document.getElementById(
  "task-panel-list",
) as HTMLUListElement;
const taskPanelEmpty = document.getElementById("task-panel-empty")!;
const screenRecordingBanner = document.getElementById(
  "screen-recording-banner",
)!;
const screenRecordingBannerMessage = document.getElementById(
  "screen-recording-banner-message",
)!;
const screenRecordingGrantButton = document.getElementById(
  "screen-recording-grant-button",
) as HTMLButtonElement;
const screenRecordingSettingsButton = document.getElementById(
  "screen-recording-settings-button",
) as HTMLButtonElement;
const accessibilityBanner = document.getElementById("accessibility-banner")!;
const accessibilityBannerMessage = document.getElementById(
  "accessibility-banner-message",
)!;
const accessibilitySettingsButton = document.getElementById(
  "accessibility-settings-button",
) as HTMLButtonElement;

let pollHandle: ReturnType<typeof setInterval> | null = null;
let tickHandle: ReturnType<typeof setInterval> | null = null;
let idlePollHandle: ReturnType<typeof setInterval> | null = null;
let projectsSettingPollHandle: ReturnType<typeof setInterval> | null = null;
let projectsSettingCheckInFlight = false;
let screenRecordingPollHandle: ReturnType<typeof setInterval> | null = null;
let runningEntry: TimeEntry | null = null;

let serverOffsetMs = 0;
/**
 * The running entry's worked time as of `accountWorkedMsAt`, counted on
 * this device's clock from there. Seeded from the server only when the app
 * opens or something changed elsewhere — see refreshStatus.
 */
let accountWorkedMs = 0;
let accountWorkedMsAt: number | null = null;
/** The account total frozen at the instant this device paused. */
let pausedAtWorkedMs = 0;
let pendingSwitch: { projectId: string | null; taskId: string | null } | null = null;
let projects: TrackedProject[] = [];
/** False until a project list has actually come back — an empty `projects` alone can't tell "none" from "not loaded". */
let projectsLoaded = false;
/**
 * Whether this organisation tracks time against Projects. Off, there is no
 * list to pick from: the timer is one button and entries carry no Project.
 */
let projectsEnabled = true;

/**
 * Entries with no Project share one bucket in the per-Project totals. So do
 * all entries while Projects are off, including ones tracked back when they
 * were on: their Project is hidden, not gone, and counting them apart would
 * split one day's time across buckets nobody can see.
 */
const NO_PROJECT_KEY = "";
function projectKey(projectId: string | null): string {
  return projectsEnabled ? (projectId ?? NO_PROJECT_KEY) : NO_PROJECT_KEY;
}

let todaySecondsByProject = new Map<string, number>();
/**
 * The day's finished seconds as the server's union counts them — the figure
 * the dashboard quotes. Entries with no Project belong to no Project's total,
 * so only this has them. Null until the server has answered.
 */
let todayWorkedBaselineSeconds: number | null = null;
/**
 * Whether today's totals have been read since sign-in. Until then Today is
 * shown faded: a plain 0 reads as "your time is missing".
 */
let todayTotalsLoaded = false;
/** The day `todaySecondsByProject` was read for, so a new day re-reads it. */
let todaySecondsDayStart: number | null = null;
/** Completed entries already folded into the totals, so a later read adds
 * only what is genuinely new. */
let countedEntryIds = new Set<string>();
/** The limit stop already shown, so a repeated report doesn't reopen it. */
let shownLimitKey: string | null = null;
/** When the totals were last reconciled against the server. */
let todaySecondsReconciledAt = 0;
let currentProjectTasks: TrackedTask[] = [];
let selectedTaskId: string | null = null;
// The Project `currentProjectTasks` was loaded for.
let tasksProjectId: string | null = null;
// A Task picked while stopped, which the next play starts on.
let pendingTaskChoice: { projectId: string; taskId: string | null } | null =
  null;
// 24×24 icons. "Stop" rather than pause: pausing ends the entry.
const PLAY_PATH =
  "M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z";
const STOP_PATH =
  "M8 5h8a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3V8a3 3 0 0 1 3-3z";
/** A status poll older than this reads as minutes ago rather than "just now". */
const SYNC_FRESH_MS = 60_000;
let lastSyncedAt: number | null = null;
let syncFailing = false;

/** Per-Project total elements, so the 1s tick updates text instead of rebuilding rows. */
const projectTotalElements = new Map<string, HTMLElement>();

let idlePolicy: IdlePolicy | null = null;
/** See `startOfToday` — null until a poll has said when the day began. */
let organisationDayStartsAt: number | null = null;
let idlePolicyLoadedAt = 0;
let lastIdleSeconds = 0;
let idleHandled = false;
/**
 * The idle stretch tracking is stopped for while the prompt waits — see
 * idle-hold.ts. Mirrored on disk by main, so it outlives a reload.
 */
let idleHold: IdleHold | null = null;
/** Keep, Discard and a resume on wake all restart the timer; only one may run at a time, start to totals. */
let idleRestartInFlight = false;

function showTrackingError(message: string): void {
  trackingError.textContent = message;
  trackingError.hidden = false;
  // The compact bar has no room for it — open the full window instead.
  setCompact(false);
  // And make sure it is seen: a refusal can only arrive while the window is
  // hidden if the action came from outside it, and an error nobody can see
  // is an error nobody reads. A notification for someone busy elsewhere;
  // the window comes forward only if they have stepped away.
  void window.api.windowControls.surface({
    title: "Hi Day couldn't do that",
    body: message,
  });
}

async function callTracking<T>(
  fn: () => Promise<TrackingResult<T>>,
): Promise<TrackingResult<T>> {
  const result = await fn();
  if (!result.ok && result.unauthorized) {
    showLoginView("You've been signed out — please log in to continue.");
  }
  return result;
}

function handleTrackingFailure(
  result: {
    message: string;
    unauthorized?: boolean;
    status?: number;
  },
  /**
   * Where to put the message when a question is already on screen: a dialog
   * would cover it, and the red line above the timer sits behind it, so the
   * refusal goes unseen and the button pressed looks dead. Signing out
   * still wins — the login view replaces the lot.
   */
  showInside?: (message: string) => void,
): void {
  if (result.unauthorized) {
    showLoginView(result.message);
    return;
  }
  if (showInside) {
    showInside(
      result.status === undefined
        ? "Hi Day can't be reached right now. Your idle time is safe — try again in a moment."
        : result.message,
    );
    // Still the sync line's business, even though the question says it too.
    if (result.status === undefined) {
      syncFailing = true;
      updateSyncStatus();
    }
    return;
  }
  // No status means the request never reached the server. That is a
  // supported state now rather than a fault (docs/adr/0025-...): nothing
  // has gone wrong, there is nothing for the person to do, and the red
  // line used to name a server address they cannot act on. The sync line
  // says it calmly instead.
  if (result.status === undefined) {
    syncFailing = true;
    updateSyncStatus();
    return;
  }
  // 403 is the organisation refusing this — a work time limit, a day
  // tracking is off on, an app it doesn't allow. That is a rule, not a
  // fault, so it gets a dialog rather than the red line above the timer,
  // which was easy to miss while looking at the Play button.
  if (result.status === 403) {
    timerBlockedTitle.textContent = "Timer could not be started";
    showTimerBlocked(result.message);
    return;
  }
  showTrackingError(result.message);
}

const autoStartNotice = document.getElementById("auto-start-notice")!;
const autoStartMessage = document.getElementById("auto-start-message")!;
const autoStartStop = document.getElementById(
  "auto-start-stop",
) as HTMLButtonElement;
const autoStartOk = document.getElementById("auto-start-ok") as HTMLButtonElement;

/**
 * Says the timer started by itself, with one click to undo it. Not raised:
 * the window is already on screen when the machine has just come on, and
 * nothing here is worth taking the foreground for.
 */
function showAutoStartNotice(): void {
  const name = trackedProjectName();
  // A question already on screen keeps the screen; the notification shelf
  // carries this instead, so the start is never silent either way.
  if (aDialogIsOpen()) {
    void window.api.windowControls.timerNotice(
      `Started timer${name ? ` for ${name}` : ""}`,
    );
    return;
  }
  autoStartMessage.textContent = name
    ? `You're now tracking time to ${name}.`
    : "You're now tracking time.";
  setMode("full", true);
  autoStartNotice.hidden = false;
  autoStartOk.focus();
}

autoStartOk.addEventListener("click", () => {
  autoStartNotice.hidden = true;
});

autoStartStop.addEventListener("click", () => {
  autoStartNotice.hidden = true;
  // The stop button's own path, which says what it did like any other.
  if (!timerToggle.disabled) void toggleTimer();
});

/**
 * Starts the timer when the machine has just been turned on, for someone
 * who asked for that in Preferences. Through the play button's own path,
 * so it can only ever start what play itself would.
 */
async function autoStartTimerIfDue(): Promise<void> {
  // Asked before the checks below, never after: main spends the power-on
  // as it answers, and a start declined here must not be offered again
  // later in the same one.
  if (!(await window.api.tracking.autoStartDue())) return;
  // Main checked these too; a question can go up in between.
  if (runningEntry || idleHold || aDialogIsOpen()) return;

  await startTracking((message) => {
    void window.api.windowControls.timerNotice(
      `Your timer did not start automatically. ${message}`,
    );
  });
  if (isTracking()) showAutoStartNotice();
}

const timerBlocked = document.getElementById("timer-blocked")!;
const timerBlockedMessage = document.getElementById("timer-blocked-message")!;
const timerBlockedDismiss = document.getElementById(
  "timer-blocked-dismiss",
) as HTMLButtonElement;

/**
 * A refusal to start — a work time limit reached, a day tracking is off
 * on — shown as a dialog rather than the red line above the timer. It is
 * a rule the organisation set, not a fault, and the inline text was easy
 * to miss while looking at the Play button.
 */
const timerBlockedResume = document.getElementById(
  "timer-blocked-resume",
) as HTMLButtonElement;

/**
 * `getAttention` is false where the caller reaches the person another way
 * (`showTimerStoppedByLimit` goes through main's stop alert).
 */
function showTimerBlocked(
  message: string,
  offerResume = false,
  getAttention = true,
): void {
  setMode("full", true);
  // Resizing alone leaves a hidden window hidden — see `showTrackingError`.
  if (getAttention) {
    void window.api.windowControls.surface({
      title: timerBlockedTitle.textContent ?? "Hi Day",
      body: message,
    });
  }
  timerBlockedMessage.textContent = message;
  timerBlockedResume.hidden = !offerResume;
  timerBlocked.hidden = false;
  (offerResume ? timerBlockedResume : timerBlockedDismiss).focus();
}

timerBlockedDismiss.addEventListener("click", () => {
  timerBlocked.hidden = true;
});

// Starts now, through the play button's own path: the refused stretch is
// gone from the server, and a start backdated over it could be refused
// again for reaching too far back.
timerBlockedResume.addEventListener("click", () => {
  timerBlocked.hidden = true;
  if (runningEntry || timerToggle.disabled) return;
  void startTracking();
});

const timerBlockedTitle = document.getElementById("timer-blocked-title")!;

/**
 * The timer was ended for them, not by them, for reaching a daily or
 * weekly limit. Says so in the same dialog a refused start uses, and asks
 * the main process to raise the window — stopping silently behind other
 * windows is how someone keeps working untracked.
 */
function showTimerStoppedByLimit(limit: {
  kind: "daily" | "weekly";
  limitHours: number;
}): void {
  const period = limit.kind === "daily" ? "today" : "this week";
  const resets = limit.kind === "daily" ? "tomorrow" : "when the week resets";
  const body =
    `You have tracked the ${formatElapsed(limit.limitHours * 3600 * 1000)} ` +
    `your organisation allows ${period}, so your timer was stopped. The time ` +
    `you tracked is saved. You can track again ${resets}.`;

  timerBlockedTitle.textContent = "Your timer has stopped";
  showTimerBlocked(body, false, false);
  void window.api.trackingAlert(
    body,
    limit.kind === "daily" ? "daily_limit" : "weekly_limit",
  );
}

function clearTrackingError(): void {
  trackingError.hidden = true;
  switchButton.hidden = true;
  pendingSwitch = null;
}

function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return [hours, minutes, seconds]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
}

/** "4:57" — hours and minutes, for the per-Project rows. */
function formatHoursMinutes(seconds: number): string {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return `${hours}:${String(minutes).padStart(2, "0")}`;
}

/** Every Project's time today, the live entry included. */
function todayTotalSeconds(): number {
  if (todayWorkedBaselineSeconds !== null) {
    const live = runningEntry
      ? Math.max(0, Math.floor(liveElapsedMs() / 1000))
      : 0;
    return todayWorkedBaselineSeconds + live;
  }
  const projectIds = new Set(todaySecondsByProject.keys());
  if (runningEntry) projectIds.add(projectKey(runningEntry.projectId));
  let total = 0;
  for (const projectId of projectIds) total += displayedSecondsFor(projectId);
  return total;
}

function updateSyncStatus(): void {
  syncStatusEl.classList.toggle("is-offline", syncFailing);
  if (syncFailing) {
    syncStatusLabelEl.textContent = "Can't reach Hi Day — retrying";
    return;
  }
  if (lastSyncedAt === null) {
    syncStatusLabelEl.textContent = "Connecting…";
    return;
  }
  const ageMs = Date.now() - lastSyncedAt;
  syncStatusLabelEl.textContent =
    ageMs < SYNC_FRESH_MS
      ? "Synced just now"
      : `Synced ${Math.floor(ageMs / 60_000)} min ago`;
}

function projectNameFor(projectId: string | null): string {
  if (!projectsEnabled || projectId === null) return "Tracking time";
  return (
    projects.find((project) => project.id === projectId)?.name ?? projectId
  );
}

// Lets a paused timer keep showing its project and frozen total.
let lastTrackedProjectId: string | null = null;

function tick(): void {
  todayTotalEl.textContent = formatElapsed(todayTotalSeconds() * 1000);
  todayTotalEl.classList.toggle("is-loading", !todayTotalsLoaded);
  updateSyncStatus();

  if (!runningEntry) {
    const projectId = lastTrackedProjectId;
    // With Projects off there is no Project to remember; the day's single
    // bucket is what a paused timer should keep showing.
    const hasTrackedTime = projectsEnabled
      ? !!projectId && projects.some((project) => project.id === projectId)
      : displayedSecondsFor(null) > 0;
    if (!hasTrackedTime) {
      timerDisplay.hidden = true;
      trackingProjectNameEl.textContent = "";
      compactProjectNameEl.textContent = "Stopped";
      compactTimerEl.textContent = formatElapsed(0);
      miniTimerEl.textContent = formatElapsed(0);
      return;
    }
    const name = projectNameFor(projectId);
    const formatted = formatElapsed(displayedSecondsFor(projectId) * 1000);
    trackingProjectNameEl.textContent = name;
    timerDisplay.hidden = false;
    timerDisplay.textContent = formatted;
    compactProjectNameEl.textContent = `${name} · Stopped`;
    compactTimerEl.textContent = formatted;
    miniTimerEl.textContent = formatted;
    return;
  }

  const name = projectNameFor(runningEntry.projectId);
  trackingProjectNameEl.textContent = name;
  compactProjectNameEl.textContent = runningEntry.pausedAt
    ? `${name} · Paused`
    : name;

  // The big clock is the running Project's own day, matching its row in the
  // list: restarting the same Project carries on from its total, and
  // switching to another starts from that Project's own.
  const seconds = displayedSecondsFor(runningEntry.projectId);
  const formatted = formatElapsed(seconds * 1000);
  timerDisplay.hidden = false;
  timerDisplay.textContent = formatted;
  compactTimerEl.textContent = formatted;
  miniTimerEl.textContent = formatted;

  const activeTotal = projectTotalElements.get(projectKey(runningEntry.projectId));
  if (activeTotal) activeTotal.textContent = formatHoursMinutes(seconds);
}

// Lets an in-flight status poll detect that its snapshot is stale.
let runningStateVersion = 0;

function setRunning(entry: TimeEntry | null): void {
  runningStateVersion++;
  // Running again, whoever started it: the stop it explained is over.
  if (entry && !entry.endedAt && !entry.pausedAt) stoppedNotice.hidden = true;
  // No longer running, however it stopped: "You're now tracking time" is
  // out of date, and it sat over the idle question that took its place.
  if (!entry || entry.endedAt || entry.pausedAt) autoStartNotice.hidden = true;
  const previous = runningEntry;
  if ((entry?.id ?? null) !== (previous?.id ?? null)) {
    // The ended entry's time stays as this device counted it, so stopping
    // doesn't jump to whatever the server booked.
    if (previous) {
      todaySecondsByProject.set(
        projectKey(previous.projectId),
        displayedSecondsFor(previous.projectId),
      );
      // Counted here, so the server's copy of this same entry is not
      // folded in again by `mergeNewTodayEntries`.
      countedEntryIds.add(previous.id);
      if (todayWorkedBaselineSeconds !== null) {
        todayWorkedBaselineSeconds += Math.max(
          0,
          Math.floor(liveElapsedMs() / 1000),
        );
      }
    }
    // A new entry counts from its own start, never from the last poll's
    // baseline — that stale baseline made a restarted timer jump ahead,
    // then back. A backdated start is minutes old on arrival, and counting
    // it from "now" dropped the stretch Keep was pressed to keep.
    accountWorkedMs = entry ? workedSoFarMs(entry) : 0;
    accountWorkedMsAt = entry ? Date.now() : null;
    pausedAtWorkedMs = entry?.pausedAt ? workedSoFarMs(entry) : 0;
  } else if (entry && previous && entry.pausedAt && !previous.pausedAt) {
    pausedAtWorkedMs = liveElapsedMs();
  } else if (entry && previous && !entry.pausedAt && previous.pausedAt) {
    accountWorkedMs = pausedAtWorkedMs;
    accountWorkedMsAt = Date.now();
  }
  if (entry) lastTrackedProjectId = entry.projectId;
  // "Accumulating", not just "an entry exists": a paused entry is still
  // non-null (endedAt stays null so the one-running-timer rule holds), so
  // keying on null-ness alone let capture accrue straight through a pause.
  const wasAccumulating =
    runningEntry !== null && runningEntry.pausedAt == null;
  runningEntry = entry;
  const isPaused = entry?.pausedAt != null;
  const isRunning = entry !== null && !isPaused;
  // One control, two faces: stop while running, play otherwise. One path
  // re-pointed, mirrored on the compact bar.
  const toggleLabel = isRunning
    ? "Stop timer"
    : entry
      ? "Resume timer"
      : "Start timer";
  for (const [button, path] of [
    [timerToggle, timerTogglePath],
    [compactTimerToggle, compactTimerTogglePath],
    [miniTimerToggle, miniTimerTogglePath],
  ] as const) {
    path.setAttribute("d", isRunning ? STOP_PATH : PLAY_PATH);
    button.setAttribute("aria-label", toggleLabel);
    button.classList.toggle("is-running", isRunning);
  }
  // Tracking answers the not-tracking nudge, however it was started: its
  // own button, the tray menu, the web, another device.
  if (isRunning) hideTrackingReminder();
  timerCard.classList.toggle("is-running", isRunning);
  compactView.classList.toggle("is-running", isRunning);
  miniView.classList.toggle("is-running", isRunning);
  timerStateEl.hidden = isRunning;
  timerStateLabelEl.textContent = isPaused ? "Paused" : "Stopped";
  renderProjects();
  if (!entry) {
    idleHandled = false;
    // A held idle stretch has no entry by design: its prompt stays up, and
    // it keeps its last reading, or a return before the next poll is missed.
    if (!idleHold) {
      lastIdleSeconds = 0;
      hideIdleBanner();
    }
  } else if (idleHold) {
    // A timer started some other way — the tray, the web, another device —
    // settles the question: tracking runs from when they pressed it, so the
    // idle stretch goes uncounted, and is said rather than dropped quietly.
    // A Keep or Discard in flight keeps its own stretch, and so does an
    // entry that reaches back over it; neither has lost anything.
    const unanswered =
      idleRestartInFlight || coversHeldStretch(entry, idleHold) ? null : idleHold;
    const uncounted = unanswered
      ? awaySeconds(unanswered, Date.now() + serverOffsetMs)
      : 0;
    hideIdleBanner();
    void window.api.idle.clearHold();
    noticeUncountedIdle("Timer started", uncounted);
  }
  // The only place "is time being tracked" changes — mirrored to main so
  // the session engine can gate on it. Pausing closes the open URL session.
  if (wasAccumulating !== isRunning) {
    window.api.urlCapture.timerStateChanged(isRunning);
  }
  tick();
}

/** Local HH:MM, on the machine's clock rather than the server's. */
function formatClockTime(iso: string): string {
  return new Date(iso).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function updateIdleStats(hold: IdleHold): void {
  idleDurationEl.textContent = formatElapsed(
    awaySeconds(hold, Date.now() + serverOffsetMs) * 1000,
  );
  idleSinceEl.textContent = formatClockTime(hold.idleStartedAt);

  idleBannerMessage.textContent = "";
  idleBannerMessage.append(
    document.createTextNode(
      hold.reason === "sleep"
        ? "Your computer was asleep while tracking "
        : "No keyboard or mouse activity while tracking ",
    ),
  );
  const projectNameStrong = document.createElement("strong");
  projectNameStrong.textContent = projectNameFor(hold.projectId);
  idleBannerMessage.append(projectNameStrong);
  idleBannerMessage.append(
    document.createTextNode(
      ". Tracking is paused — choose what to do with the idle time.",
    ),
  );
}

/** Whether `entry` reaches back over the held stretch, so none of it went uncounted. */
function coversHeldStretch(entry: TimeEntry, hold: IdleHold): boolean {
  return Date.parse(entry.startedAt) <= Date.parse(hold.idleStartedAt);
}

/** What a timer started some other way left uncounted; under a minute is not worth saying. */
function noticeUncountedIdle(lead: string, seconds: number): void {
  if (seconds < 60) return;
  showIdleNotice(
    `${lead} — the ${Math.floor(seconds / 60)} min idle before it was not counted.`,
  );
}

function showIdleError(message: string): void {
  idleError.textContent = message;
  idleError.hidden = false;
}

function showIdleBanner(hold: IdleHold): void {
  idleHold = hold;
  // Never underneath the nudge, which is about this very stretch.
  hideTrackingReminder();
  // Unanswered again, so whatever a previous answer was refused for is stale.
  idleError.textContent = "";
  idleError.hidden = true;
  // On disk as well as on screen, every time: the reminder stays quiet for
  // as long as a hold is stored, so a prompt with nothing behind it
  // collects a second popup on top — and a reload would lose it outright.
  void window.api.idle.setHold(hold);
  updateIdleStats(hold);
  idlePrompt.hidden = false;
  // Needs an answer, so it can't wait behind the compact bar or in the tray.
  // It waits in the window: someone already back at work elsewhere gets a
  // notification rather than having the window take their focus.
  setCompact(false);
  void window.api.windowControls.surface({
    title: "Were you working?",
    body: "Hi Day noticed you were away. Open it to keep or discard that time.",
  });
}

function hideIdleBanner(): void {
  idlePrompt.hidden = true;
  idleError.hidden = true;
  idleAssignList.hidden = true;
  idleHold = null;
}

/**
 * When a stop happened, as the person reads the time. The day too when it
 * was not today: a shutdown last night is said the next morning, and a
 * stop last night can be what a morning reminder is about.
 */
function stopTimeLabel(atIso: string): string {
  const at = new Date(atIso);
  const time = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (at.toDateString() === new Date().toDateString()) return time;
  return `${time} on ${at.toLocaleDateString([], { weekday: "long" })}`;
}

window.api.tracking.onAppStopped((notice) => {
  setRunning(null);
  showTimerStoppedNotice(appStopMessage(notice.reason, stopTimeLabel(notice.at)));
});

/** Why Hi Day stopped the timer as it went away last time, if it did. */
async function showAppStopNotice(): Promise<void> {
  const notice = await window.api.tracking.appStopNotice().catch(() => null);
  if (!notice) return;
  showTimerStoppedNotice(appStopMessage(notice.reason, stopTimeLabel(notice.at)));
}

/**
 * Auto-subtract stopped the timer while nobody was watching — after a long
 * sleep the person is often still at the lock screen when this runs. So it
 * stays until dismissed or the timer runs again, shown in full: the passing
 * eight-second line, in a window that may be in the tray, left a stopped
 * timer with no explanation. Someone back at the keyboard elsewhere gets a
 * notification; the window comes forward for someone still away.
 */
function showTimerStoppedNotice(message: string): void {
  stoppedNoticeMessage.textContent = message;
  stoppedNotice.hidden = false;
  setCompact(false);
  void window.api.windowControls.surface({ title: "Timer stopped", body: message });
}

function showIdleNotice(message: string): void {
  idleNotice.textContent = message;
  idleNotice.hidden = false;
  setTimeout(() => {
    idleNotice.hidden = true;
  }, 8_000);
}

async function checkIdle(): Promise<void> {
  if (idleHold) {
    await watchHeldIdle(idleHold);
    return;
  }

  // A manual pause is the person explicitly saying "not tracking right
  // now" — idle detection re-flagging or auto-subtracting on top of that
  // would just be fighting their own choice.
  if (
    !runningEntry ||
    runningEntry.pausedAt ||
    !idlePolicy ||
    idlePolicy.handling === "off"
  ) {
    return;
  }

  const idleSeconds = await window.api.idle.seconds();
  const thresholdSeconds = idlePolicy.thresholdMinutes * 60;

  const inputResumed = idleSeconds < lastIdleSeconds;
  lastIdleSeconds = idleSeconds;

  if (inputResumed) {
    // Real input happened since the last check.
    idleHandled = false;
  }

  // Before the timeout nothing happens at all: the timer keeps running and
  // coming back carries on as if nobody had left.
  if (idleSeconds < thresholdSeconds) return;

  // Stopped while the idle reading was on its way: nothing left to end.
  if (!runningEntry) return;
  // Never before the running entry began — see `idleStoppedAt`.
  const idleStartedAtIso = idleStoppedAt(
    Date.now() + serverOffsetMs,
    idleSeconds,
    runningEntry.startedAt,
  );

  if (idlePolicy.handling === "auto_subtract") {
    if (idleHandled) return;
    idleHandled = true;
    const result = await callTracking(() =>
      window.api.tracking.stop(idleStartedAtIso, "idle"),
    );
    if (result.ok) {
      setRunning(null);
      showTimerStoppedNotice(
        `Timer stopped automatically after ${Math.floor(idleSeconds / 60)} min idle; the idle time was not counted.`,
      );
    }
    return;
  }

  if (idleHandled) return;
  idleHandled = true;
  await holdAtTimeout(idleStartedAtIso);
}

/**
 * The timeout is reached: tracking stops where input stopped and waits for
 * an answer, rather than running on — a question nobody answers must not
 * run up hours on its own. The hold is written first, so the stop that
 * empties the timer cannot also close the prompt.
 */
async function holdAtTimeout(idleStartedAt: string): Promise<void> {
  if (!runningEntry) return;
  // A hold is already stored — a sleep main is settling, or one waiting
  // for its prompt — and two would stop the same entry twice.
  if (await window.api.idle.hold()) return;
  const hold: IdleHold = {
    projectId: runningEntry.projectId,
    taskId: runningEntry.taskId,
    idleStartedAt,
    returnedAt: null,
    reason: "timeout",
  };
  await window.api.idle.setHold(hold);
  idleHold = hold;

  const result = await callTracking(() => window.api.tracking.stop(idleStartedAt, "idle"));
  if (!result.ok) {
    idleHold = null;
    await window.api.idle.clearHold();
    handleTrackingFailure(result);
    return;
  }
  setRunning(null);
  showIdleBanner(hold);
}

/** While the prompt waits: notes when input comes back, and keeps "Idle for" current until it does. */
async function watchHeldIdle(hold: IdleHold): Promise<void> {
  if (hold.returnedAt === null) {
    const idleSeconds = await window.api.idle.seconds();
    const inputResumed = idleSeconds < lastIdleSeconds;
    lastIdleSeconds = idleSeconds;
    if (inputResumed) {
      const returnedAt = new Date(
        Date.now() + serverOffsetMs - idleSeconds * 1000,
      ).toISOString();
      const updated = await window.api.idle.markReturned(returnedAt);
      if (idleHold && updated) idleHold = updated;
    }
  }
  if (idleHold) updateIdleStats(idleHold);
}

/**
 * A hold left from a sleep, or from before a reload or relaunch: resumes
 * it, asks about it, or lets it go, by how long the person was away.
 * Whoever is at the machine when this runs is back, so a hold with no
 * return recorded gets one now.
 */
let settlingIdleHold: Promise<void> | null = null;
/** One at a time: a wake and a launch can ask together, and two would answer twice. */
function settleIdleHold(): Promise<void> {
  settlingIdleHold ??= settleIdleHoldOnce().finally(() => {
    settlingIdleHold = null;
  });
  return settlingIdleHold;
}

async function settleIdleHoldOnce(): Promise<void> {
  const stored = await window.api.idle.hold();
  if (!stored) return;
  // Tracking again already — started on the web, say — so nothing is held.
  // Asked for rather than assumed: `runningEntry` is this window's last
  // belief, and after a long sleep it is stale — main ended that entry
  // on waking. No answer at all means ask, which loses nothing.
  const live = await window.api.tracking.status().catch(() => null);
  const liveEntry = live?.ok ? live.data.entry : null;
  if (liveEntry) {
    await window.api.idle.clearHold();
    if (!coversHeldStretch(liveEntry, stored)) {
      noticeUncountedIdle(
        "Tracking resumed elsewhere",
        awaySeconds(stored, Date.now() + serverOffsetMs),
      );
    }
    return;
  }
  const hold = stored.returnedAt
    ? stored
    : ((await window.api.idle.markReturned(new Date().toISOString())) ?? stored);

  if (!idlePolicy) await loadIdlePolicy();
  // With idle handling off there is no idle time to keep or discard: main
  // ended the entry at the sleep itself, and all that is left is to say so.
  if (idlePolicy?.handling === "off" && hold.reason === "sleep") {
    await window.api.idle.clearHold();
    showTimerStoppedNotice(appStopMessage("sleep", stopTimeLabel(hold.idleStartedAt)));
    return;
  }
  // With no policy to measure against, asking is the one choice that loses nothing.
  const decision = idlePolicy
    ? decideOnReturn(hold, idlePolicy, Date.now())
    : ({ kind: "ask" } as const);

  if (decision.kind === "resume") {
    idleHold = hold;
    await restartAfterIdle(decision.startedAt);
    return;
  }
  if (decision.kind === "ask") {
    showIdleBanner(hold);
    return;
  }
  await window.api.idle.clearHold();
  showTimerStoppedNotice(
    `Timer stopped after ${Math.floor(awaySeconds(hold, Date.now()) / 60)} min away; the idle time was not counted.`,
  );
}

/**
 * Starts tracking again after a hold — from `startedAt` on the held
 * Project and Task, or on `assignTo` with no Task, since a Task belongs to
 * one Project and can't follow the time elsewhere.
 *
 * `idleSeconds` records how much of the new entry is idle time the person
 * chose to keep, and is passed by **Keep alone**. Discard starts from when
 * they came back, so its entry contains none; a short sleep resumed without
 * asking never reached the organisation's own idle threshold, so by that
 * definition it is not idle time to flag.
 */
async function restartAfterIdle(
  startedAt: string,
  assignTo?: string,
  idleSeconds?: number,
): Promise<void> {
  const hold = idleHold;
  if (!hold || idleRestartInFlight) return;
  const projectId = assignTo ?? hold.projectId;
  const taskId = assignTo ? null : hold.taskId;

  // Held until the totals are in too, so a second click can't start over
  // a restart that is still finishing.
  idleRestartInFlight = true;
  try {
    const startResult = await callTracking(() =>
      window.api.tracking.start(projectId, taskId, startedAt, idleSeconds),
    );
    if (!startResult.ok) {
      // Still unanswered — a work limit, say, refused it — so the hold
      // stays and the prompt with it: dropping them would lose the idle
      // time with no way left to keep or discard it. Re-read rather than
      // reused: they may have come back while the start was in flight.
      showIdleBanner((await window.api.idle.hold()) ?? hold);
      handleTrackingFailure(startResult, showIdleError);
      return;
    }
    hideIdleBanner();
    await window.api.idle.clearHold();
    // The held stretch is now either back on the Project, moved, or dropped.
    await refreshTodayTotals();
    // On the clock straight away, counted from the entry's own start.
    setRunning(startResult.data);
    // Then confirmed against the server, which counts it the same way
    // (`workedSeconds` is the union of the open entries, from their own
    // starts) — the resync a relaunch does. Not for a start that was only
    // queued: offline that figure is the cache's projection for the entry
    // which just ended, and it would overwrite an exact one with an old one.
    if (!startResult.fromCache) await refreshStatus(true);
  } finally {
    idleRestartInFlight = false;
  }
}

/** Seconds already tracked against a Project today, plus the live entry if it is that Project's. */
function displayedSecondsFor(projectId: string | null): number {
  const recorded = todaySecondsByProject.get(projectKey(projectId)) ?? 0;
  if (!runningEntry || projectKey(runningEntry.projectId) !== projectKey(projectId)) {
    return recorded;
  }
  return recorded + Math.max(0, Math.floor(liveElapsedMs() / 1000));
}

/**
 * What an entry has already run for when this device adopts it: nothing for
 * an ordinary start at "now", minutes for a backdated one — Keep after an
 * idle stretch, or a start queued offline and replayed later. Today's share
 * of it only, since the per-day totals it joins are the day's alone.
 */
function workedSoFarMs(entry: TimeEntry): number {
  const startedMs = Date.parse(entry.startedAt);
  if (Number.isNaN(startedMs)) return 0;
  const from = Math.max(startedMs, startOfToday());
  const now = Date.now() + serverOffsetMs;
  const pausedMs = entry.pausedAt ? Date.parse(entry.pausedAt) : NaN;
  const to = Number.isNaN(pausedMs) ? now : pausedMs;
  // `?? 0`, as main does: this goes straight onto the clock, where one
  // `undefined` — an entry cached by an older build — reads as NaN.
  const paused = (entry.pausedSeconds ?? 0) * 1000;
  return Math.max(0, to - from - paused);
}

/**
 * Elapsed time of the CURRENT entry only. Frozen at the pause instant while
 * paused, so a paused timer stops climbing without losing what it had.
 */
function liveElapsedMs(): number {
  if (!runningEntry) return 0;

  if (runningEntry.pausedAt) return pausedAtWorkedMs;
  // setRunning sets this whenever an entry starts running.
  return accountWorkedMs + (Date.now() - (accountWorkedMsAt ?? Date.now()));
}

/**
 * Shows today's total as last saved here, so a later open of the day starts
 * from the real number instead of a faded 0. The server's figure replaces it
 * when it lands, and wins if it lands first. Today only: the Project rows
 * are drawn from the server's answer.
 */
async function showSavedTodayTotals(): Promise<void> {
  const saved = await window.api.tracking.savedTodayTotals();
  if (!saved || todayTotalsLoaded) return;
  todayWorkedBaselineSeconds = saved.workedSeconds;
  todayTotalsLoaded = true;
  tick();
}

/** Re-reads today's per-Project totals from completed entries. */
async function refreshTodayTotals(): Promise<void> {
  const from = new Date(startOfToday()).toISOString();
  const to = new Date().toISOString();
  // Asked alongside the entries rather than after them: Today waits on one
  // round trip, not two.
  const totalsRequest = window.api.tracking.completedTotals(from, to);
  const result = await window.api.tracking.entriesBetween(from, to);
  if (!result.ok) return; // transient — keep whatever totals we already had

  const counted = new Set<string>();
  for (const entry of result.data) {
    if (entry.durationSeconds === null) continue;
    counted.add(entry.id);
  }
  const totals = await completedTotalsByProject(
    result.data,
    from,
    to,
    totalsRequest,
  );
  todaySecondsByProject = totals;
  todaySecondsDayStart = startOfToday();
  countedEntryIds = counted;
  todaySecondsReconciledAt = Date.now();
  todayTotalsLoaded = true;
  // Now, not at the next second's tick: the faded 0 should give way to the
  // real figure the moment it lands.
  tick();
}

/**
 * Today's finished seconds per Project, and (as a side effect) this
 * machine's own. The server counts a stretch the web and this machine both
 * tracked once; summing each entry's own duration would count it twice.
 * Falls back to that sum only if the server can't answer, leaving this
 * machine's own figure as it was.
 * A running entry is excluded either way: tick() adds its time live.
 */
async function completedTotalsByProject(
  entries: TrackedEntry[],
  from: string,
  to: string,
  // Already on its way, when the caller asked for it alongside the entries.
  totalsRequest = window.api.tracking.completedTotals(from, to),
): Promise<Map<string, number>> {
  const totals = new Map<string, number>();
  const result = await totalsRequest;
  if (result.ok) {
    todayWorkedBaselineSeconds = result.data.workedSeconds;
    // Without Projects the day is a single bucket, so the union is the figure.
    if (!projectsEnabled) {
      totals.set(projectKey(null), result.data.workedSeconds);
    } else {
      for (const project of result.data.projects) {
        totals.set(projectKey(project.projectId), project.seconds);
      }
    }
    return totals;
  }
  todayWorkedBaselineSeconds = null;
  for (const entry of entries) {
    if (entry.durationSeconds === null) continue;
    const key = projectKey(entry.projectId);
    totals.set(key, (totals.get(key) ?? 0) + entry.durationSeconds);
  }
  return totals;
}

/**
 * Folds in completed entries this agent has not counted yet — time added
 * from the web console, or tracked on another machine. Deliberately
 * *additive*: replacing the totals would re-derive the baseline the live
 * tick counts up from, and any disagreement between the server's clock
 * and this one would show as the display jumping backwards.
 */
async function mergeNewTodayEntries(): Promise<void> {
  const from = new Date(startOfToday()).toISOString();
  const to = new Date().toISOString();
  const result = await window.api.tracking.entriesBetween(from, to);
  if (!result.ok) return; // transient — try again on the next poll

  todaySecondsReconciledAt = Date.now();
  let added = false;
  for (const entry of result.data) {
    // The running entry belongs to the live tick, which counts it up from
    // this baseline — folding it in here too would count it twice. A
    // duration is not enough to tell: the server reports one for an entry
    // that is still open.
    if (entry.durationSeconds === null) continue;
    if (runningEntry && entry.id === runningEntry.id) continue;
    // Without an id there is no telling this apart from time already
    // counted, and adding it twice is worse than missing it.
    if (!entry.id) continue;
    if (countedEntryIds.has(entry.id)) continue;
    countedEntryIds.add(entry.id);
    added = true;
  }
  if (!added) return;
  // Re-derived from the server rather than added to: the new entry may
  // overlap time already counted (the web running beside this machine).
  todaySecondsByProject = await completedTotalsByProject(result.data, from, to);
  renderProjects();
  tick();
}

function renderProjects(): void {
  projectList.innerHTML = "";
  projectTotalElements.clear();
  projectCountEl.textContent = projectsLoaded ? String(projects.length) : "…";
  // Until the list has come back, an empty one means "not loaded", not "none".
  projectListLoading.hidden = projectsLoaded;

  const query = projectSearch.value.trim().toLowerCase();
  const matches = projects.filter(
    (project) =>
      !query ||
      project.name.toLowerCase().includes(query) ||
      (project.client ?? "").toLowerCase().includes(query),
  );
  projectListEmpty.hidden = matches.length > 0 || projects.length === 0;

  for (const project of matches) {
    // Stays on the last-tracked Project after a stop, so it is one click
    // to pick back up.
    const isActive =
      (runningEntry?.projectId ?? lastTrackedProjectId) === project.id;
    // Only the project actually accruing time counts as running — the
    // active-but-paused one still offers play, because that is what
    // clicking it does.
    const isRunningHere =
      runningEntry?.projectId === project.id && runningEntry.pausedAt == null;

    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("aria-current", String(isActive));
    button.setAttribute(
      "aria-label",
      `${isRunningHere ? "Stop tracking" : "Track"} ${project.name}`,
    );
    button.classList.toggle("is-running", isRunningHere);
    // Each row starts a timer, so none can work while tracking is blocked.
    // The banner above already says why; a red error repeating it is noise.
    button.disabled = trackingToggleBlocked;

    const iconWrapper = document.createElement("span");
    iconWrapper.className = "project-icon";
    iconWrapper.setAttribute("aria-hidden", "true");
    if (isRunningHere) {
      // Three level bars: this one is live.
      for (let bar = 0; bar < 3; bar++) {
        const barEl = document.createElement("span");
        barEl.className = "project-icon-bar";
        iconWrapper.appendChild(barEl);
      }
    } else {
      const icon = document.createElementNS(
        "http://www.w3.org/2000/svg",
        "svg",
      );
      icon.setAttribute("viewBox", "0 0 24 24");
      icon.setAttribute("width", "12");
      icon.setAttribute("height", "12");
      const iconPath = document.createElementNS(
        "http://www.w3.org/2000/svg",
        "path",
      );
      iconPath.setAttribute("d", "M7 4.5v15l13-7.5z");
      iconPath.setAttribute("fill", "currentColor");
      icon.appendChild(iconPath);
      iconWrapper.appendChild(icon);
    }

    const label = document.createElement("span");
    label.className = "project-name";
    label.textContent = project.client
      ? `${project.name} (${project.client})`
      : project.name;

    const text = document.createElement("span");
    text.className = "project-text";
    text.append(label);

    const total = document.createElement("span");
    total.className = "project-total";
    total.textContent = formatHoursMinutes(displayedSecondsFor(project.id));

    projectTotalElements.set(project.id, total);
    button.append(iconWrapper, text, total);
    button.addEventListener("click", () => void selectProject(project.id));

    const item = document.createElement("li");
    item.appendChild(button);
    projectList.appendChild(item);
  }
}

/**
 * Moves the timer onto a Project. Switching while something is running uses
 * the atomic switch (one stop-then-start in a single transaction) so no
 * moment is double-counted or lost between the two.
 */
async function selectProject(projectId: string): Promise<void> {
  if (trackingToggleBlocked) return;
  clearTrackingError();

  // Clicking the row that is currently running pauses it — the row shows a
  // pause icon, so doing nothing would make that icon a lie.
  if (runningEntry?.projectId === projectId && !runningEntry.pausedAt) {
    const paused = await window.api.tracking.pause();

    if (paused.ok) setRunning(null);
    else handleTrackingFailure(paused);
    return;
  }

  pendingTaskChoice = null;
  await loadTasks(projectId);
  const taskId = selectedTaskId;

  const result = runningEntry
    ? await window.api.tracking.switchTo(projectId, taskId)
    : await window.api.tracking.start(projectId, taskId);

  if (!result.ok) {
    handleTrackingFailure(result);
    return;
  }
  setRunning(result.data);
}

// --- Window-tracking permission banner ----------------------------------

async function refreshCapturePermissionBanner(): Promise<CapturePermissionStatus | null> {
  const result = await window.api.tracking.permissionStatus();
  if (!result.ok) return null;
  const status = result.data;

  // Screen Recording is what window titles and screenshots need — titles
  // only matter while apps are tracked at all.
  const isMacCaptureGate =
    status.platform === "macos" &&
    ((status.appUrlTracking !== "off" && status.windowTrackingEnabled) ||
      status.screenshotsEnabled);
  const isWaylandScreenshotGate =
    status.platform === "linux" &&
    status.waylandUnsupported &&
    status.screenshotsEnabled;
  // Two different Wayland states reach the same button: no grant at all
  // (nothing is captured), and a grant that works but plays the shutter
  // sound on every capture. The second one is still worth offering — one
  // click moves it to the silent path — so it shows the banner too, with
  // wording that doesn't claim screenshots are off when they aren't.
  const isWaylandNoisyGate =
    isWaylandScreenshotGate && status.waylandCaptureIsNoisy;
  screenRecordingBanner.hidden = !(
    ((isMacCaptureGate || isWaylandScreenshotGate) &&
      !status.screenRecordingGranted) ||
    isWaylandNoisyGate
  );
  screenRecordingBannerMessage.textContent = isWaylandNoisyGate
    ? "Screenshots play a shutter sound — grant screen access again to silence them."
    : isWaylandScreenshotGate
      ? "Screenshots are off — needs a one-time screen access grant."
      : "Window title tracking is off — needs Screen Recording access.";
  // No Linux equivalent of macOS's Screen Recording settings pane to open.
  screenRecordingSettingsButton.hidden = status.platform !== "macos";

  // Accessibility serves Firefox's URLs while URLs are tracked, and
  // keystroke/click counts whenever activity is recorded; asked for only
  // when something will use it.
  accessibilityBanner.hidden = !(
    status.platform === "macos" &&
    ((status.appUrlTracking === "apps_urls" && !status.accessibilityGranted) ||
      status.inputCountsNeedAccess)
  );
  accessibilityBannerMessage.textContent = status.accessibilityGuidance;

  return status;
}

function stopScreenRecordingGrantPolling(): void {
  if (screenRecordingPollHandle) clearInterval(screenRecordingPollHandle);
  screenRecordingPollHandle = null;
}

screenRecordingGrantButton.addEventListener("click", () => {
  void window.api.tracking.requestScreenRecordingAccess().then(() => {
    stopScreenRecordingGrantPolling();
    const deadline = Date.now() + SCREEN_RECORDING_POLL_TIMEOUT_MS;
    screenRecordingPollHandle = setInterval(() => {
      void (async () => {
        const status = await refreshCapturePermissionBanner();
        // Still noisy means the grant didn't move to the silent path yet —
        // `screenRecordingGranted` was already true before the click.
        if (
          (status?.screenRecordingGranted && !status.waylandCaptureIsNoisy) ||
          Date.now() > deadline
        ) {
          stopScreenRecordingGrantPolling();
        }
      })();
    }, SCREEN_RECORDING_POLL_INTERVAL_MS);
  });
});

screenRecordingSettingsButton.addEventListener("click", () => {
  void window.api.tracking.openPrivacySettings("screenRecording");
});

accessibilitySettingsButton.addEventListener("click", () => {
  void window.api.tracking.openPrivacySettings("accessibility");
});

/**
 * "signedOut" means the login screen is already showing; "failed" means the
 * request didn't get through (the real error is on screen) and the list is
 * still empty — callers chaining further tracking setup should stop either way.
 */
async function loadProjects(): Promise<"ok" | "failed" | "signedOut"> {
  const setting = await window.api.tracking.projectsSetting();
  // A server that predates the setting answers 404, and every organisation it
  // serves has Projects — carrying on as before beats retrying forever.
  if (!setting.ok && setting.status !== 404) {
    handleTrackingFailure(setting);
    return setting.unauthorized ? "signedOut" : "failed";
  }
  projectsEnabled = setting.ok ? setting.data.projectsEnabled : true;
  applyProjectsMode();

  if (!projectsEnabled) {
    projects = [];
    projectsLoaded = true;
    await refreshTodayTotals();
    renderProjects();
    return "ok";
  }

  // Read while the list loads rather than after it, so Today fills in
  // sooner. Today's totals don't depend on the list.
  const totalsLoad = refreshTodayTotals();
  const result = await window.api.tracking.listProjects();
  if (!result.ok) {
    handleTrackingFailure(result);
    return result.unauthorized ? "signedOut" : "failed";
  }

  projects = result.data;
  projectsLoaded = true;
  await totalsLoad;
  renderProjects();

  if (projects.length > 0) {
    await loadTasks(projects[0].id);
  }
  return "ok";
}

/** With Projects off there is nothing to search, list, pick a task from or move idle time to. */
function applyProjectsMode(): void {
  searchSection.hidden = !projectsEnabled;
  projectsSection.hidden = !projectsEnabled;
  taskTrigger.hidden = !projectsEnabled;
  idleAssignToggle.hidden = !projectsEnabled;
  // The day's total belongs to the Project picture too: with Projects off
  // there is one bucket, and the figure says nothing the running clock
  // above it does not already say.
  todayStat.hidden = !projectsEnabled;
  // Both of its cells are gone, and an empty grid still occupies its row.
  timerStats.hidden = todayStat.hidden && taskTrigger.hidden;
}

/** Tells the person an admin just switched Projects on or off under them. */
function showProjectsChangeBanner(enabled: boolean): void {
  projectsChangeTitle.textContent = enabled
    ? "Projects are now on"
    : "Projects are now off";
  projectsChangeMessage.textContent = enabled
    ? "Your admin turned Projects on. Pick a Project to track your time against."
    : "Your admin turned Projects off. Time is now tracked without a Project.";
  // The banner lives in the tracking view, which the smaller sizes hide.
  setMode("full", true);
  projectsChangeBanner.hidden = false;
  void window.api.windowControls.surface({
    title: projectsChangeTitle.textContent,
    body: projectsChangeMessage.textContent,
  });
}

projectsChangeOkButton.addEventListener("click", () => {
  projectsChangeBanner.hidden = true;
});

/**
 * Picks up an admin switching Projects on or off while the app is open, by
 * rerunning setup — which re-reads the setting and the list. Quiet on any
 * failure: the status poll already reports an unreachable server.
 */
async function refreshProjectsSetting(
  { includeList = true }: { includeList?: boolean } = {},
): Promise<void> {
  const setting = await window.api.tracking.projectsSetting();
  if (!setting.ok) return;
  if (setting.data.projectsEnabled !== projectsEnabled) {
    // Show the list's loading state at once, rather than leaving the space
    // empty until setup has fetched the projects.
    projectsEnabled = setting.data.projectsEnabled;
    projectsLoaded = false;
    applyProjectsMode();
    renderProjects();
    showProjectsChangeBanner(projectsEnabled);
    await initTracking();
    return;
  }
  if (projectsEnabled && includeList) await refreshProjectList();
}

/** The fast poll: skips overlapping runs, since a flip reruns setup, which is slow. */
async function checkProjectsSettingFlip(): Promise<void> {
  if (projectsSettingCheckInFlight) return;
  projectsSettingCheckInFlight = true;
  try {
    await refreshProjectsSetting({ includeList: false });
  } finally {
    projectsSettingCheckInFlight = false;
  }
}

/**
 * Picks up Projects created, renamed or removed since setup, which loaded the
 * list once. Redraws only when something changed, and leaves the task list
 * alone so a poll never disturbs a picker the person has open.
 */
async function refreshProjectList(): Promise<void> {
  const result = await window.api.tracking.listProjects();
  if (!result.ok) return;
  const signature = (list: TrackedProject[]): string =>
    list.map((project) => `${project.id}:${project.name}`).join("|");
  if (signature(result.data) === signature(projects)) return;
  projects = result.data;
  renderProjects();
}

function updateCurrentTaskLabel(): void {
  const task = currentProjectTasks.find((t) => t.id === selectedTaskId);
  currentTaskLabelEl.textContent = task ? task.name : "No task";
}

async function loadTasks(projectId: string): Promise<void> {
  const result = await callTracking(() =>
    window.api.tracking.listTasks(projectId),
  );
  currentProjectTasks = [];
  selectedTaskId = null;
  tasksProjectId = projectId;
  if (!result.ok) {
    // Offline, tasks are optional and starting/switching still works (it is
    // queued), so only a real rejection or a sign-out is worth a banner.
    if (result.unauthorized || result.status !== undefined) {
      handleTrackingFailure(result);
    }
    updateCurrentTaskLabel();
    return;
  }

  currentProjectTasks = result.data.tasks.filter(
    (task) => task.status !== "closed",
  );
  updateCurrentTaskLabel();
}

function formatTaskDate(iso: string): string {
  return new Date(iso).toLocaleDateString([], {
    month: "short",
    day: "numeric",
  });
}

function renderTaskPanelList(): void {
  const query = taskSearch.value.trim().toLowerCase();
  const matches = currentProjectTasks.filter(
    (task) =>
      !query ||
      task.name.toLowerCase().includes(query) ||
      (task.description ?? "").toLowerCase().includes(query),
  );

  taskPanelList.innerHTML = "";

  const noTaskButton = document.createElement("button");
  noTaskButton.type = "button";
  noTaskButton.textContent = "No task";
  noTaskButton.classList.toggle("is-selected", selectedTaskId === null);
  noTaskButton.addEventListener("click", () => void chooseTask(null));
  const noTaskItem = document.createElement("li");
  noTaskItem.appendChild(noTaskButton);
  taskPanelList.appendChild(noTaskItem);

  for (const task of matches) {
    const button = document.createElement("button");
    button.type = "button";
    button.classList.toggle("is-selected", selectedTaskId === task.id);

    const name = document.createElement("span");
    name.className = "task-panel-task-name";
    name.textContent = task.name;
    button.appendChild(name);

    if (task.description) {
      const description = document.createElement("span");
      description.className = "task-panel-description";
      description.textContent = task.description;
      button.appendChild(description);
    }

    const dates = document.createElement("span");
    dates.className = "task-panel-dates";
    dates.textContent = `Created ${formatTaskDate(task.createdAt)} · Updated ${formatTaskDate(task.updatedAt)}`;
    button.appendChild(dates);

    button.addEventListener("click", () => void chooseTask(task.id));

    const item = document.createElement("li");
    item.appendChild(button);
    taskPanelList.appendChild(item);
  }

  taskPanelEmpty.hidden = matches.length > 0;
}

/** The Task the timer is on — or, when stopped, the one play would start on. */
async function currentTaskFor(projectId: string): Promise<string | null> {
  if (runningEntry?.projectId === projectId) return runningEntry.taskId;
  if (pendingTaskChoice?.projectId === projectId) {
    return pendingTaskChoice.taskId;
  }
  const remembered = await window.api.tracking.lastProject();
  return remembered?.projectId === projectId ? remembered.taskId : null;
}

async function openTaskPanel(): Promise<void> {
  const projectId =
    runningEntry?.projectId ?? lastTrackedProjectId ?? projects[0]?.id;
  if (!projectId) return;

  const taskId = await currentTaskFor(projectId);
  await loadTasks(projectId);
  if (currentProjectTasks.some((task) => task.id === taskId)) {
    selectedTaskId = taskId;
    updateCurrentTaskLabel();
  }
  taskPanelProject.textContent = projectNameFor(projectId);
  taskSearch.value = "";
  renderTaskPanelList();
  taskPanel.hidden = false;
  taskSearch.focus();
}

function closeTaskPanel(): void {
  taskPanel.hidden = true;
}

/**
 * Puts the timer on a Task. Running, that's a switch — the time so far stays
 * on the old Task; stopped, the next play starts on it.
 */
async function chooseTask(taskId: string | null): Promise<void> {
  selectedTaskId = taskId;
  updateCurrentTaskLabel();
  closeTaskPanel();
  const projectId = tasksProjectId;
  if (!projectId) return;

  if (!runningEntry || runningEntry.pausedAt) {
    pendingTaskChoice = { projectId, taskId };
    return;
  }
  if (runningEntry.projectId !== projectId || runningEntry.taskId === taskId) {
    return;
  }

  const previousTaskId = runningEntry.taskId;
  clearTrackingError();
  const result = await callTracking(() =>
    window.api.tracking.switchTo(projectId, taskId),
  );
  if (result.ok) {
    setRunning(result.data);
    return;
  }
  // Still on the old task, so the label shouldn't claim otherwise.
  selectedTaskId = previousTaskId;
  updateCurrentTaskLabel();
  handleTrackingFailure(result);
}

taskTrigger.addEventListener("click", () => void openTaskPanel());
projectSearch.addEventListener("input", renderProjects);
taskPanelClose.addEventListener("click", closeTaskPanel);
taskSearch.addEventListener("input", renderTaskPanelList);

/**
 * When the organisation's day began — the boundary the server counts every
 * day from. Computed by main (`day-boundary.ts`) and carried on the status
 * poll, since this side of the tsconfig boundary cannot reach it. The
 * machine's own midnight stands in until the first poll answers, which is
 * all an agent that has never reached anybody can honestly draw.
 */
function startOfToday(): number {
  if (organisationDayStartsAt !== null) return organisationDayStartsAt;
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
}

async function reconcileDayBoundary(entry: TimeEntry): Promise<boolean> {
  if (new Date(entry.startedAt).getTime() >= startOfToday()) return false;

  if (entry.pausedAt) {
    const result = await callTracking(() =>
      window.api.tracking.stop(entry.pausedAt!),
    );
    if (!result.ok) return false;
    setRunning(null);
  } else {
    const result = await callTracking(() =>
      window.api.tracking.switchTo(entry.projectId, entry.taskId),
    );
    if (!result.ok) return false;
    setRunning(result.data);
  }
  // A new day: yesterday's totals no longer apply.
  await refreshTodayTotals();
  tick();
  return true;
}

/**
 * Polls the server for the running entry. The displayed time runs on this
 * device's clock and is re-read from the server only when `resync` is set
 * (the app opening or reopening), when the running entry was started or
 * stopped somewhere else, or when the day rolls over — never just because
 * the server's count differs from ours.
 */
async function refreshStatus(resync = false): Promise<void> {
  const versionAtStart = runningStateVersion;
  // A thrown read is a failed sync, no different from an `{ ok: false }`
  // answer: the real IPC resolves even offline (main serves from cache),
  // but the poll fires this as a floating promise, so a read that does
  // throw must not leak as an unhandled rejection. onWake catches too;
  // keeping the function total means no caller has to.
  const result = await callTracking(() => window.api.tracking.status()).catch(
    () => null,
  );
  if (!result) {
    syncFailing = true;
    updateSyncStatus();
    return;
  }
  if (!result.ok) {
    if (result.unauthorized) {
      showLoginView(result.message);
      return;
    }

    syncFailing = true;
    updateSyncStatus();
    return;
  }
  // `ok` no longer means the server answered: the main process serves
  // these from what it remembered when it cannot be reached, which is
  // what keeps the clock running. Stale is not failed, but it is not
  // synced either, and the line must not claim otherwise.
  syncFailing = result.fromCache === true;
  if (!syncFailing) lastSyncedAt = Date.now();
  updateSyncStatus();
  // Re-read now and then, so an admin's change to idle handling reaches a
  // signed-in desktop — and a missed first fetch doesn't leave it off.
  if (!idlePolicy || Date.now() - idlePolicyLoadedAt > IDLE_POLICY_REFRESH_MS) {
    void loadIdlePolicy();
  }
  const dayStartsAt = result.data.dayStartsAt;
  if (dayStartsAt) organisationDayStartsAt = Date.parse(dayStartsAt);
  serverOffsetMs = new Date(result.data.now).getTime() - Date.now();
  const workedMs = (result.data.workedSeconds ?? 0) * 1000;
  const receivedAt = Date.now();

  // Reported for a couple of minutes after the stop, so it reaches this
  // client even when another one's poll did the stopping — hence shown
  // once per stop here rather than once per report.
  const limit = result.data.limitReached;
  const limitKey = limit ? `${limit.kind}:${limit.limitHours}` : null;
  if (limitKey && limitKey !== shownLimitKey) {
    shownLimitKey = limitKey;
    showTimerStoppedByLimit(limit!);
  } else if (!limitKey) {
    shownLimitKey = null;
  }

  const entry = result.data.entry;
  if (entry && (await reconcileDayBoundary(entry))) {
    return; // reconcile already applied the correct state
  }
  // A click finished mid-poll; applying this snapshot would revert it.
  if (versionAtStart !== runningStateVersion) return;

  // The same entry with a new start: someone corrected it on the web, and
  // the clock has to count from there rather than from the old start.
  const startEditedElsewhere =
    entry !== null &&
    runningEntry !== null &&
    entry.id === runningEntry.id &&
    entry.startedAt !== runningEntry.startedAt;
  const changedElsewhere =
    (entry?.id ?? null) !== (runningEntry?.id ?? null) || startEditedElsewhere;
  setRunning(entry);
  if (resync || changedElsewhere) {
    accountWorkedMs = workedMs;
    accountWorkedMsAt = receivedAt;
    if (entry?.pausedAt) pausedAtWorkedMs = workedMs;
    tick();
  } else if (todaySecondsDayStart === startOfToday()) {
    // Totals are already this day's, so nothing needs re-deriving — but
    // time added from the web console changes neither the running entry
    // nor the day, so without this it would never appear here at all.
    if (Date.now() - todaySecondsReconciledAt >= TODAY_MERGE_INTERVAL_MS) {
      await mergeNewTodayEntries();
    }
    return;
  }
  // Also reached when the day rolled over, or the totals never loaded.
  await refreshTodayTotals();
  tick();
}

function startPolling(): void {
  stopPolling();
  void refreshStatus();
  pollHandle = setInterval(() => {
    void refreshStatus();
    void refreshProjectsSetting();
    void refreshCapturePermissionBanner();
  }, STATUS_POLL_INTERVAL_MS);
  projectsSettingPollHandle = setInterval(
    () => void checkProjectsSettingFlip(),
    PROJECTS_SETTING_POLL_INTERVAL_MS,
  );
  tickHandle = setInterval(tick, 1000);
  idlePollHandle = setInterval(() => void checkIdle(), IDLE_POLL_INTERVAL_MS);
}

function stopPolling(): void {
  if (pollHandle) clearInterval(pollHandle);
  if (tickHandle) clearInterval(tickHandle);
  if (idlePollHandle) clearInterval(idlePollHandle);
  if (projectsSettingPollHandle) clearInterval(projectsSettingPollHandle);
  projectsSettingPollHandle = null;
  pollHandle = null;
  tickHandle = null;
  idlePollHandle = null;
  stopScreenRecordingGrantPolling();
}

/**
 * Resolves which Project a start should track against, so neither
 * play nor the stopped timer card ever has to prompt:
 *   1. whatever the timer last ran against, if it is still available, else
 *   2. the first Project in the list.
 * Returns null only when the account has no Projects at all.
 */
async function resolveProjectToTrack(): Promise<{
  projectId: string;
  taskId: string | null;
} | null> {
  if (projects.length === 0) return null;

  const remembered = await window.api.tracking.lastProject();
  if (
    remembered &&
    projects.some((project) => project.id === remembered.projectId)
  ) {
    return remembered;
  }
  return { projectId: projects[0].id, taskId: null };
}

/** Starts a new entry against the resolved Project, when play is pressed. */
async function startTracking(
  /**
   * Where a refusal goes instead of the dialog or the red line — the
   * automatic start reports it to the notification shelf, since nobody
   * clicked anything and so nothing needs dismissing.
   */
  reportRefusal?: (message: string) => void,
): Promise<void> {
  if (!projectsLoaded) {
    // Setup is still waiting on its retry. Retrying now reaches the server,
    // so an ended session lands on the login screen instead of "No projects".
    await initTracking();
    // Signed out, still unreachable, or a timer turned up running elsewhere.
    if (!projectsLoaded || runningEntry) return;
  }
  clearTrackingError();
  const resolved: { projectId: string | null; taskId: string | null } | null =
    projectsEnabled
      ? await resolveProjectToTrack()
      : { projectId: null, taskId: null };
  if (!resolved) {
    const message = "No projects are available to track time against.";
    if (reportRefusal) reportRefusal(message);
    else showTrackingError(message);
    return;
  }
  const target =
    resolved.projectId !== null &&
    pendingTaskChoice?.projectId === resolved.projectId
      ? pendingTaskChoice
      : resolved;
  pendingTaskChoice = null;

  if (target.projectId !== null) {
    void loadTasks(target.projectId).then(() => {
      if (target.taskId) {
        selectedTaskId = target.taskId;
        updateCurrentTaskLabel();
      }
    });
  }

  const result = await window.api.tracking.start(
    target.projectId,
    target.taskId,
  );
  if (result.ok) {
    setRunning(result.data);
    return;
  }

  // Only a refusal reaches the shelf. An unreached request is not one: the
  // start was queued and will be replayed with its real time
  // (docs/adr/0025-...), so the sync line owns it — and that path's wording
  // is about idle time being safe, which this is not.
  handleTrackingFailure(
    result,
    result.status === undefined ? undefined : reportRefusal,
  );
  if (result.runningEntry && !result.unauthorized) {
    pendingSwitch = { projectId: target.projectId, taskId: target.taskId };
    switchButton.hidden = false;
  }
}

/** Set while the organisation tracks from another client. */
let trackingToggleBlocked = false;

/** Whether time is accruing right now — a paused entry is not. */
function isTracking(): boolean {
  return runningEntry !== null && runningEntry.pausedAt === null;
}

/** The Project a notice should name, where there is one to name. */
function trackedProjectName(): string | null {
  if (!projectsEnabled || !runningEntry?.projectId) return null;
  return projectNameFor(runningEntry.projectId);
}

/**
 * Start or stop, for the play button, both small bars and the tray's own
 * menu item. Each confirms itself with a desktop notification, which is
 * the only sign of it at all when the window is not on screen.
 */
async function toggleTimer(): Promise<void> {
  const wasTracking = isTracking();
  const stopping = wasTracking ? trackedProjectName() : null;
  timerToggle.disabled = true;
  try {
    if (!runningEntry) {
      await startTracking();
    } else {
      clearTrackingError();
      // `pausedAt` is never set any more — pausing ends the entry — so this
      // always pauses, and starting again goes through the branch above.
      // `resume` stays reachable for an older agent.
      const result = runningEntry.pausedAt
        ? await window.api.tracking.resume()
        : await window.api.tracking.pause();
      if (result.ok) {
        setRunning(result.data.endedAt ? null : result.data);
      } else if (/no timer is currently running/i.test(result.message)) {
        // Already stopped server-side: resync instead of showing an error.
        await refreshStatus();
      } else {
        handleTrackingFailure(result);
      }
    }
  } finally {
    timerToggle.disabled = trackingToggleBlocked;
  }
  // Unchanged means it was refused, and the refusal brings the window
  // forward by itself — claiming a start that did not happen would be
  // worse than saying nothing.
  if (isTracking() === wasTracking) return;
  const name = isTracking() ? trackedProjectName() : stopping;
  void window.api.windowControls.timerNotice(
    `${isTracking() ? "Started" : "Stopped"} timer${name ? ` for ${name}` : ""}`,
  );
}

timerToggle.addEventListener("click", () => void toggleTimer());

// Both bars' buttons do exactly what the full window's does.
for (const button of [compactTimerToggle, miniTimerToggle]) {
  button.addEventListener("click", () => {
    if (!timerToggle.disabled) timerToggle.click();
  });
}

switchButton.addEventListener("click", () => {
  void (async () => {
    if (!pendingSwitch) return;
    const { projectId, taskId } = pendingSwitch;
    const result = await callTracking(() =>
      window.api.tracking.switchTo(projectId, taskId),
    );
    if (result.ok) {
      clearTrackingError();
      setRunning(result.data);
      // That ended the entry running elsewhere, which this device never
      // counted — only the server has its time.
      await refreshTodayTotals();
      tick();
    } else {
      handleTrackingFailure(result);
    }
  })();
});

idleKeepButton.addEventListener("click", () => {
  if (idleHold) {
    void restartAfterIdle(
      keepStartedAt(idleHold),
      undefined,
      awaySeconds(idleHold, Date.now() + serverOffsetMs),
    );
  }
});

idleDiscardButton.addEventListener("click", () => {
  if (idleHold) {
    void restartAfterIdle(
      discardStartedAt(idleHold, new Date(Date.now() + serverOffsetMs).toISOString()),
    );
  }
});

idleAssignToggle.addEventListener("click", () => {
  idleAssignList.hidden = !idleAssignList.hidden;
  if (idleAssignList.hidden) return;

  idleAssignList.innerHTML = "";
  const otherProjects = projects.filter(
    (project) => project.id !== idleHold?.projectId,
  );
  for (const project of otherProjects) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = project.name;
    button.addEventListener(
      "click",
      () => {
        if (idleHold) {
          void restartAfterIdle(
            keepStartedAt(idleHold),
            project.id,
            awaySeconds(idleHold, Date.now() + serverOffsetMs),
          );
        }
      },
    );

    const item = document.createElement("li");
    item.appendChild(button);
    idleAssignList.appendChild(item);
  }
});

async function loadIdlePolicy(): Promise<void> {
  const result = await callTracking(() => window.api.tracking.idlePolicy());
  if (result.ok) {
    idlePolicy = result.data;
    idlePolicyLoadedAt = Date.now();
  }
}

let trackingRetryHandle: ReturnType<typeof setTimeout> | null = null;

function cancelTrackingRetry(): void {
  if (trackingRetryHandle) clearTimeout(trackingRetryHandle);
  trackingRetryHandle = null;
}

let initTrackingRun: Promise<void> | null = null;

/** Joins a setup already in flight — a play click and a scheduled retry must not both start a timer. */
function initTracking(): Promise<void> {
  initTrackingRun ??= runInitTracking().finally(() => {
    initTrackingRun = null;
  });
  return initTrackingRun;
}

async function runInitTracking(): Promise<void> {
  cancelTrackingRetry();
  clearTrackingError();
  // Not awaited: it is local and quick, and must not hold up the server reads.
  void showSavedTodayTotals();
  const projectsResult = await loadProjects();
  if (projectsResult === "signedOut") return; // already on the login screen
  if (projectsResult === "failed") {
    // Autostart at OS login often runs before the network is up. Without a
    // retry the list stays empty for the whole session — only logging out
    // and back in (which reruns this) used to recover it.
    trackingRetryHandle = setTimeout(
      () => void initTracking(),
      STATUS_POLL_INTERVAL_MS,
    );
    return;
  }

  await loadIdlePolicy();

  try {
    await refreshStatus(true);
  } catch (error) {
    console.error("[tracking] first status refresh failed:", error);
  }

  // Left from a sleep, or from before a reload or relaunch. After the
  // refresh above, never behind it: a failed read must not swallow a
  // question nobody has answered.
  await settleIdleHold();

  // A stop Hi Day made itself as it went away last time — an update
  // restart or a shutdown — said before anything else can start a timer.
  await showAppStopNotice();

  // Turning the machine on starts the timer, for someone who asked for
  // that in Preferences. After the question above, which comes first.
  await autoStartTimerIfDue();

  // Never starts the timer: quitting stopped it, and only the person
  // pressing play starts it again. Shows what play would resume instead,
  // with that Project's time so far today.
  if (projectsEnabled && !runningEntry && !lastTrackedProjectId) {
    const target = await resolveProjectToTrack();
    if (target && !runningEntry) {
      lastTrackedProjectId = target.projectId;
      renderProjects();
      tick();
    }
  }

  void refreshCapturePermissionBanner();
  // The event only fires on a change, so a window opening mid-pause (or
  // reopening after a renderer crash) has to ask.
  void window.api.tracking.capturePaused().then(showCapturePaused);
  void window.api.tracking.syncBacklog().then(showSyncBacklog);
  startPolling();
  // Last: the prompt should land on a screen that has finished drawing,
  // and `refreshStatus` above has already settled what is running.
  void askAboutRecoveredTimer();
}

/**
 * An admin restricting tracking to another client. The server has already
 * ended any running entry, so this only says so and stops offering
 * buttons that would be refused. Neutral styling, not `error-text`.
 */
function hideTrackingReminder(): void {
  reminderBanner.hidden = true;
  reminderKeepStop = null;
}

/**
 * "I was working, keep that time": starts again from where the idle stop
 * ended the entry, on the same work, with the whole gap sent as idle time
 * kept — the same flag an idle Keep sets, which admins see on the entry.
 */
reminderKeepButton.addEventListener("click", () => {
  const stop = reminderKeepStop;
  hideTrackingReminder();
  if (!stop) return;
  const idleSeconds = Math.max(
    0,
    Math.round((Date.now() + serverOffsetMs - Date.parse(stop.at)) / 1000),
  );
  void (async () => {
    const result = await callTracking(() =>
      window.api.tracking.start(stop.projectId, stop.taskId, stop.at, idleSeconds),
    );
    if (!result.ok) {
      handleTrackingFailure(result);
      return;
    }
    setRunning(result.data);
    await refreshStatus(true);
  })();
});

reminderDismissButton.addEventListener("click", hideTrackingReminder);
reminderStartButton.addEventListener("click", () => {
  hideTrackingReminder();
  // The main toggle's own path, so this can never start a timer it
  // would have refused.
  if (!timerToggle.disabled) timerToggle.click();
});

/**
 * Whether something is already asking for an answer. Each covers the whole
 * window, so a second buries the question and takes the clicks meant for it.
 */
function aDialogIsOpen(): boolean {
  return [...document.querySelectorAll<HTMLElement>(".close-prompt")].some(
    (dialog) => dialog !== reminderBanner && !dialog.hidden,
  );
}

window.api.windowControls.onTrackingReminder((reminder) => {
  // One question at a time: over the idle question this buries it, and its
  // "Start timer" answers that question by accident — a fresh entry from
  // now, the idle stretch dropped. Dropped rather than queued; the next one
  // is due in an interval, by when the question is usually answered.
  if (aDialogIsOpen()) return;
  // The banner lives in the tracking view, which the smaller sizes
  // hide; centred, because growing from a corner runs off screen.
  setMode("full", true);
  // Why the timer stopped, when Hi Day stopped it, before anything else.
  const lastStop = reminder.lastStop ?? null;
  // The reminder now says why; the stopped banner saying it too would
  // put the same sentence on screen twice.
  if (lastStop) stoppedNotice.hidden = true;
  reminderBannerMessage.textContent = reminderMessage({
    ...reminder,
    trackedTodaySeconds: todayTotalSeconds(),
    ...(lastStop
      ? { stoppedBecause: stopReasonMessage(lastStop, stopTimeLabel(lastStop.at)) }
      : {}),
  });
  reminderKeepStop = lastStop && offersKeepFromReminder(lastStop) ? lastStop : null;
  reminderKeepButton.hidden = reminderKeepStop === null;
  reminderBanner.hidden = false;
  // Again now the resize is done: main raises before any of this runs,
  // and going full drops the always-on-top the smaller views hold.
  void window.api.windowControls.show();
});

const syncDrainingDialog = document.getElementById("sync-draining")!;
const syncDrainingCount = document.getElementById("sync-draining-count")!;
const syncDrainingCountdown = document.getElementById(
  "sync-draining-countdown",
)!;
const syncDrainingBody = document.getElementById("sync-draining-body")!;
const syncDrainingSaving = document.getElementById("sync-draining-saving")!;
const syncDrainingTitleUploading = document.getElementById(
  "sync-draining-title-uploading",
)!;
const syncDrainingTitleClosing = document.getElementById(
  "sync-draining-title-closing",
)!;
const syncDrainingTitleLeft = document.getElementById(
  "sync-draining-title-left",
)!;
const syncDrainingLeft = document.getElementById("sync-draining-left")!;
const syncDrainingClose = document.getElementById(
  "sync-draining-close",
) as HTMLButtonElement;

/**
 * Shown for the whole of quitting, not only when there is a backlog:
 * stopping the timer is a network call, so even an empty queue leaves
 * the window sitting there unexplained, which reads as a hang.
 *
 * Two different true things. With records waiting the count is the
 * point — a number falling towards zero lets somebody decide whether to
 * wait, where a spinner only says "wait". With nothing waiting, claiming
 * data has not been sent would be a lie. Close always quits; the data
 * goes up on the next launch.
 */
function showSyncDraining(
  progress: { remaining: number; secondsLeft: number; leftForNextLaunch?: boolean } | null,
): void {
  if (progress === null) {
    syncDrainingDialog.hidden = true;
    return;
  }

  const { remaining, secondsLeft } = progress;
  // Time is up with records still here: they wait on this computer for the
  // next launch, and the person has to know to open Hi Day again.
  const left = progress.leftForNextLaunch === true && remaining > 0;
  const uploading = remaining > 0 && !left;
  syncDrainingTitleUploading.hidden = !uploading;
  syncDrainingTitleClosing.hidden = remaining > 0;
  syncDrainingTitleLeft.hidden = !left;
  syncDrainingBody.hidden = !uploading;
  syncDrainingSaving.hidden = remaining > 0;
  syncDrainingLeft.hidden = !left;
  syncDrainingCount.hidden = remaining === 0;
  syncDrainingCount.textContent = left
    ? `${remaining} ${remaining === 1 ? "record is" : "records are"} still waiting to upload.`
    : uploading
      ? `Remaining records: ${remaining}`
      : "";
  // Only while something is actually being waited on. With nothing to
  // send the dialog is gone in a moment, and counting down to it would
  // be theatre.
  //
  // Deliberately not `aria-live`: the count of records announcing itself
  // is useful, a number repeating every second over the top of it is
  // not — a screen reader would talk continuously and bury the part that
  // matters.
  syncDrainingCountdown.hidden = !uploading;
  syncDrainingCountdown.textContent = uploading
    ? `Closing in ${secondsLeft}…`
    : "";

  if (syncDrainingDialog.hidden) {
    setMode("full", true);
    syncDrainingDialog.hidden = false;
    syncDrainingClose.focus();
  }
}

syncDrainingClose.addEventListener("click", () => {
  syncDrainingDialog.hidden = true;
  window.api.windowControls.closeSyncDraining();
});

window.api.windowControls.onSyncDraining(showSyncDraining);

const syncBacklogBanner = document.getElementById("sync-backlog")!;

/**
 * Tracked data has stopped reaching the server for long enough to say so.
 * Distinct from the quiet "Can't reach Hi Day — retrying" line, which is
 * right for an outage that fixes itself. `role="alert"`, unlike the other
 * banners: this one asks the person to do something.
 */
const syncBacklogDialog = document.getElementById("sync-backlog-dialog")!;
const syncBacklogBody = document.getElementById("sync-backlog-body")!;
const syncBacklogClose = document.getElementById(
  "sync-backlog-close",
) as HTMLButtonElement;

/**
 * Whether this stretch of not-uploading has already been raised. The
 * dialog interrupts, so it gets one chance per episode: nagging every
 * fifteen seconds would make people dismiss it without reading, and the
 * banner is already there as the standing reminder. Cleared when the
 * queue drains, so a *later* failure is news again.
 */
let syncBacklogRaised = false;

/** The warning's text, held until the person is looking at the window. */
let syncBacklogPending: string | null = null;

function openSyncBacklogDialog(message: string): void {
  syncBacklogPending = null;
  syncBacklogRaised = true;
  syncBacklogBody.textContent = message;
  // The smaller views have no room for a dialog, and growing from a
  // corner runs it off screen — same treatment as the other two.
  setMode("full", true);
  syncBacklogDialog.hidden = false;
  syncBacklogClose.focus();
}

/**
 * Main sends this only once the timer has stopped with data still waiting
 * (never while it runs), and the count as it changes.
 *
 * Shown in the window only: it never brings the window forward itself.
 * Doing that made Hi Day take over the screen every time an unreliable
 * connection dropped. Getting someone's attention while the window is out
 * of sight is main's job, through the same rules as update notices. The
 * dialog waits until the window is being looked at.
 */
function showSyncBacklog(message: string | null): void {
  syncBacklogBanner.textContent = message ?? "";
  syncBacklogBanner.hidden = !message;

  if (!message) {
    syncBacklogRaised = false;
    syncBacklogPending = null;
    syncBacklogDialog.hidden = true;
    return;
  }
  if (syncBacklogRaised) {
    // Already up: keep the count it shows current.
    syncBacklogBody.textContent = message;
    return;
  }
  if (document.hasFocus()) openSyncBacklogDialog(message);
  else syncBacklogPending = message;
}

window.addEventListener("focus", () => {
  if (syncBacklogPending !== null) openSyncBacklogDialog(syncBacklogPending);
});

syncBacklogClose.addEventListener("click", () => {
  // Dismisses the interruption only. The banner stays until the data
  // actually goes up, so closing this cannot make the problem look solved.
  syncBacklogDialog.hidden = true;
});

window.api.windowControls.onSyncBacklog(showSyncBacklog);

const capturePausedBanner = document.getElementById("capture-paused")!;

/**
 * Capture stopped for settings a week unconfirmed. Purely a notice, and
 * deliberately not `tracking:notice`: that channel blocks the play
 * button on purpose. Tracking time and photographing a screen are
 * different promises, and only the second expires.
 */
function showCapturePaused(paused: boolean): void {
  capturePausedBanner.hidden = !paused;
}

window.api.windowControls.onCapturePaused(showCapturePaused);
// The screen-capture grant is per screen setup, so the banner offering it
// follows the screens rather than waiting for the next poll.
window.api.windowControls.onScreensChanged(() => {
  void refreshCapturePermissionBanner();
});
// Main may have stopped the timer on waking, after a sleep that reached
// the timeout, which this window never saw — so the status is read before
// the hold is judged.
window.api.idle.onWake(() => {
  void (async () => {
    // Refreshed first, so the hold is judged against what is really
    // running — but never depended on: chaining the question behind this
    // read let one rejected call swallow it until the next relaunch.
    try {
      await refreshStatus();
    } catch (error) {
      console.error("[idle] status refresh on wake failed:", error);
    }
    await settleIdleHold();
    await autoStartTimerIfDue();
  })();
});

const recoveredTimerPrompt = document.getElementById("recovered-timer")!;
const recoveredTimerMessage = document.getElementById(
  "recovered-timer-message",
)!;
const recoveredTimerTitle = document.getElementById("recovered-timer-title")!;
const recoveredTimerKeep = document.getElementById(
  "recovered-timer-keep",
) as HTMLButtonElement;
const recoveredTimerDiscard = document.getElementById(
  "recovered-timer-discard",
) as HTMLButtonElement;

/**
 * A timer still running at startup only happens after a crash — every
 * ordinary quit stops it first. The minutes nobody observed are put to
 * the person rather than credited or docked silently.
 */
async function askAboutRecoveredTimer(): Promise<void> {
  const recovered = await window.api.tracking.recoveredTimer();
  if (!recovered) return;

  const at = new Date(recovered.lastSeenAt).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
  const minutes = Math.max(1, Math.round(recovered.silentForMs / 60_000));
  setMode("full", true);
  const copy = recoveredTimerCopy(recovered.reason, at, minutes);
  recoveredTimerTitle.textContent = copy.title;
  recoveredTimerMessage.textContent = copy.message;
  recoveredTimerPrompt.hidden = false;
  recoveredTimerKeep.focus();
}

async function answerRecoveredTimer(keep: boolean): Promise<void> {
  recoveredTimerPrompt.hidden = true;
  await window.api.tracking.answerRecoveredTimer(keep);
  // Either answer changes what is running, so re-read rather than let the
  // display stand on an assumption.
  await refreshStatus(true);
}

recoveredTimerKeep.addEventListener("click", () => {
  void answerRecoveredTimer(true);
});
recoveredTimerDiscard.addEventListener("click", () => {
  void answerRecoveredTimer(false);
});

/**
 * Time tracked offline that the server would not take when it was finally
 * handed over — an archived Project, a limit reached, a start older than
 * a device may reach back. Dropping these in silence left somebody to
 * find the hole in their own timesheet weeks later; the same dialog a
 * refused start uses says it while they can still remember the work.
 */
window.api.windowControls.onRefusedTime((refused) => {
  if (refused.length === 0) return;
  void (async () => {
    // Read first: the refusal is often what ended the timer, and whether
    // to offer a restart depends on what is running now, not before.
    await refreshStatus(true);
    const notice = refusedTimeNotice(refused, {
      timerStopped: !runningEntry || Boolean(runningEntry.pausedAt),
    });
    timerBlockedTitle.textContent = notice.title;
    showTimerBlocked(notice.body, notice.offerResume);
  })();
});
/**
 * The tray's Start/Stop item, taking the same click the play button does
 * rather than a second path into starting: that one already resolves the
 * Project, handles a timer running elsewhere, honours a refusal, and says
 * what it did.
 */
window.api.windowControls.onTrayToggleTimer(() => {
  if (timerToggle.disabled) return;
  void toggleTimer();
});

/**
 * A tray "Recent projects" pick, through the same path as clicking the
 * Project's row. Except on the one already running: there the row pauses,
 * and a menu item that reads as "track this" must not stop tracking.
 */
window.api.windowControls.onTrayTrackProject((projectId) => {
  if (!projectsLoaded || timerToggle.disabled) return;
  if (runningEntry?.projectId === projectId && !runningEntry.pausedAt) return;
  if (!projects.some((project) => project.id === projectId)) return;
  void selectProject(projectId);
});

window.api.windowControls.onTraySignOut(() => {
  document.getElementById("logout-button")!.click();
});

window.api.windowControls.onTrackingNotice((notice) => {
  trackingNotice.textContent = notice ?? "";
  // Truthiness, not `!== null`: an older main process sends `undefined`,
  // which must not show an empty banner and disable the toggle.
  trackingNotice.hidden = !notice;
  trackingToggleBlocked = Boolean(notice);
  timerToggle.disabled = trackingToggleBlocked;
  compactTimerToggle.disabled = trackingToggleBlocked;
  renderProjects();
  if (notice) void refreshStatus(true);
});

// Closing the window only hides it to the tray, so reopening it doesn't rerun
// setup — re-read the day's time from the server here instead.
window.api.windowControls.onReopened(() => {
  if (pollHandle) {
    // Settled here too: a wake the OS never reported leaves the question on
    // disk with nothing to put it back, and this is what they do next.
    void refreshStatus(true)
      .catch((error: unknown) =>
        console.error("[tracking] status refresh on reopen failed:", error),
      )
      .then(settleIdleHold);
    void refreshProjectsSetting();
  }
});

void init();

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic-file';
import type { ReminderSettings } from './tracking-reminder';

const SETUP_FILE_NAME = 'setup-state.json';

/** What closing the window does, once the person has said "remember my choice". */
export type CloseAction = 'minimize' | 'quit';

/** One-time steps and remembered answers for this install. */
interface SetupState {
  closeAction?: CloseAction;
  waylandScreenshotGranted?: boolean;
  /** From before tokens were kept per screen setup — see `waylandScreenCastToken`. */
  waylandScreenCastToken?: string;
  /** ScreenCast restore tokens, one per screen setup (screen-setup.ts). */
  waylandScreenCastTokens?: Record<string, string>;
  reminderSettings?: ReminderSettings;
  compactAlwaysOnTop?: boolean;
  autoStartTimer?: boolean;
  lastAutoStartedBoot?: string;
  lastAutoStartedDay?: string;
  /** The last day a timer was seen running here — see `rememberTimerRan`. */
  lastTimerRunDay?: string;
  /** A stop Hi Day made itself and has not said why yet — see `rememberAppStop`. */
  pendingAppStop?: PendingAppStop;
  webAppUrl?: string;
  serverUrl?: string;
}

/**
 * Deliberately its own file rather than a field on the stored session:
 * logging out calls `AuthStore.clear()`, which deletes `session.dat`
 * outright, and a flag kept there would bring the first-run screen back on
 * every re-login. This survives logout, re-pairing and an update installed
 * over the top — only wiping the app's data clears it.
 */
function filePath(userDataDir: string): string {
  return join(userDataDir, SETUP_FILE_NAME);
}

function read(userDataDir: string): SetupState {
  const path = filePath(userDataDir);
  if (!existsSync(path)) return {};

  try {
    return JSON.parse(readFileSync(path, 'utf-8')) as SetupState;
  } catch {
    // A truncated or hand-edited file reads as "nothing done yet". Showing
    // a one-time screen a second time is a far smaller cost than throwing
    // on startup, which would leave the app with no window at all.
    return {};
  }
}


/**
 * Whether the one-time Linux/Wayland "Grant Access" portal call (see
 * screenshot-portal.ts) has been approved on this machine. The portal has
 * no query-only API, so this is our own record — kept here rather than in
 * the session because the grant belongs to the machine, not the login.
 */
export function hasWaylandScreenshotGrant(userDataDir: string): boolean {
  return read(userDataDir).waylandScreenshotGranted === true;
}

export function markWaylandScreenshotGranted(userDataDir: string): void {
  write(userDataDir, { ...read(userDataDir), waylandScreenshotGranted: true });
}

/**
 * The ScreenCast portal's restore token for the silent Wayland capture path
 * (see screencast-portal.ts), for one screen setup (screen-setup.ts): GNOME
 * remembers a choice as one particular screen, so each setup keeps its own.
 * Separate from `waylandScreenshotGranted`: that one records the Screenshot
 * portal's grant, which stays the fallback. Single-use — every capture
 * hands back a new one to store in its place.
 *
 * An earlier version kept a single token for no recorded setup. Until a
 * token is saved under a setup it answers for any — the setup in use when
 * the update lands is the likeliest to be the one it was made in.
 */
export function waylandScreenCastToken(
  userDataDir: string,
  setupKey: string,
): string | null {
  const state = read(userDataDir);
  if (state.waylandScreenCastTokens) {
    return state.waylandScreenCastTokens[setupKey] ?? null;
  }
  return state.waylandScreenCastToken ?? null;
}

export function rememberWaylandScreenCastToken(
  userDataDir: string,
  setupKey: string,
  token: string | null,
): void {
  const state = read(userDataDir);
  const tokens = { ...(state.waylandScreenCastTokens ?? {}) };
  if (token) tokens[setupKey] = token;
  else delete tokens[setupKey];
  state.waylandScreenCastTokens = tokens;
  delete state.waylandScreenCastToken;
  write(userDataDir, state);
}

/**
 * The Hi Day server this install talks to, as typed on the login screen.
 *
 * Kept here rather than on the session because signing out must not forget
 * it — the address is exactly what you need in order to sign back in, and
 * a self-hoster who had to retype their server every time would rightly
 * consider the field broken. Null until somebody changes it, which leaves
 * the built-in default in charge.
 */
export function rememberedServerUrl(userDataDir: string): string | null {
  return read(userDataDir).serverUrl ?? null;
}

export function rememberServerUrl(
  userDataDir: string,
  serverUrl: string | null,
): void {
  const state = read(userDataDir);
  if (serverUrl === null) {
    delete state.serverUrl;
    write(userDataDir, state);
    return;
  }
  write(userDataDir, { ...state, serverUrl });
}

/** Kept so a signed-out agent can still nudge: settings arrive over an
 * authenticated poll, and silence is worst on exactly that morning. */
export function cachedReminderSettings(
  userDataDir: string,
): ReminderSettings | null {
  return read(userDataDir).reminderSettings ?? null;
}

export function cacheReminderSettings(
  userDataDir: string,
  settings: ReminderSettings,
): void {
  write(userDataDir, { ...read(userDataDir), reminderSettings: settings });
}

/**
 * Whether the compact bar floats; the smallest view always does. A
 * machine preference, not an account one. Defaults on, because the bar
 * has always floated and dropping that silently would surprise.
 */
export function compactAlwaysOnTop(userDataDir: string): boolean {
  return read(userDataDir).compactAlwaysOnTop !== false;
}

export function setCompactAlwaysOnTop(
  userDataDir: string,
  pinned: boolean,
): void {
  write(userDataDir, { ...read(userDataDir), compactAlwaysOnTop: pinned });
}

/**
 * Whether turning the machine on starts the timer too — see
 * `auto-start.ts`. A machine preference, not an account one: "this is the
 * laptop I work on" is a property of the laptop.
 *
 * On unless turned off, hence `!== false` rather than `=== true`: a
 * preference somebody has to find before the feature does anything is a
 * feature nobody has, and the dialog it raises offers to stop the timer it
 * started.
 */
export function autoStartTimer(userDataDir: string): boolean {
  return read(userDataDir).autoStartTimer !== false;
}

export function setAutoStartTimer(userDataDir: string, on: boolean): void {
  write(userDataDir, { ...read(userDataDir), autoStartTimer: on });
}

/**
 * The power-on and the day this last answered for — started a timer, or
 * deliberately declined to. Remembered so that a crash relaunch or an
 * update restart on the same machine does not start a second timer, and so
 * that a start something else displaced does not turn up hours later.
 */
export function lastAutoStartedBoot(userDataDir: string): string | null {
  return read(userDataDir).lastAutoStartedBoot ?? null;
}

export function lastAutoStartedDay(userDataDir: string): string | null {
  return read(userDataDir).lastAutoStartedDay ?? null;
}

/**
 * Both at once, in one write: a day remembered without its power-on, or
 * the reverse, reads as half an answer and starts a second timer. `boot`
 * is null where the machine cannot tell its power-ons apart, and the day
 * then carries the answer alone.
 */
export function rememberAutoStarted(
  userDataDir: string,
  boot: string | null,
  day: string,
): void {
  const state: SetupState = { ...read(userDataDir), lastAutoStartedDay: day };
  if (boot !== null) state.lastAutoStartedBoot = boot;
  write(userDataDir, state);
}

/**
 * The last day a timer ran on this machine. Auto-start is for the start of
 * the working day, and a day a timer has already run on has started — so a
 * relaunch later that day is not a morning, whoever started the timer.
 */
export function lastTimerRunDay(userDataDir: string): string | null {
  return read(userDataDir).lastTimerRunDay ?? null;
}

/** Written only when the day changes: the gate reports every poll. */
export function rememberTimerRan(userDataDir: string, day: string): void {
  const state = read(userDataDir);
  if (state.lastTimerRunDay === day) return;
  write(userDataDir, { ...state, lastTimerRunDay: day });
}

/**
 * A running timer Hi Day ended, or left open, as it went away by itself —
 * restarting for an update, or the computer shutting down. On disk because
 * the process saying why is never the one that stopped it.
 */
export interface PendingAppStop {
  reason: 'update' | 'shutdown';
  /** When, on the machine's clock, as the person would read it. */
  at: string;
}

export function rememberAppStop(userDataDir: string, stop: PendingAppStop): void {
  write(userDataDir, { ...read(userDataDir), pendingAppStop: stop });
}

/** Read and forgotten in one go: the reason is said once. */
export function takeAppStop(userDataDir: string): PendingAppStop | null {
  const state = read(userDataDir);
  if (!state.pendingAppStop) return null;
  const { pendingAppStop, ...rest } = state;
  write(userDataDir, rest);
  return pendingAppStop;
}

function write(userDataDir: string, state: SetupState): void {
  mkdirSync(userDataDir, { recursive: true });
  writeFileAtomic(filePath(userDataDir), JSON.stringify(state));
}

/**
 * The web app's origin, learned from a pairing link — see
 * `web-app-url.ts`. Kept with the machine rather than the session: the
 * deployment does not change when somebody signs out.
 */
export function webAppOriginFrom(approvalUrl: string): string | null {
  try {
    return new URL(approvalUrl).origin;
  } catch {
    // Nonsense from an older or misconfigured server; the menu then
    // simply does not offer the item.
    return null;
  }
}

export function rememberWebAppUrl(userDataDir: string, approvalUrl: string): void {
  const origin = webAppOriginFrom(approvalUrl);
  if (!origin) return;
  write(userDataDir, { ...read(userDataDir), webAppUrl: origin });
}

/** Null until this install has paired at least once. */
export function cachedWebAppUrl(userDataDir: string): string | null {
  return read(userDataDir).webAppUrl ?? null;
}

/** The remembered answer to the close prompt, or null to ask every time. */
export function rememberedCloseAction(userDataDir: string): CloseAction | null {
  const action = read(userDataDir).closeAction;
  // Anything else (a hand-edited file) means ask, never a silent quit.
  return action === 'minimize' || action === 'quit' ? action : null;
}

/** Remembers `action` for every later close; null goes back to asking. */
export function rememberCloseAction(userDataDir: string, action: CloseAction | null): void {
  const state = read(userDataDir);
  if (action) state.closeAction = action;
  else delete state.closeAction;
  write(userDataDir, state);
}

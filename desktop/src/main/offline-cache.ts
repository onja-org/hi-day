import { mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { readFileIfExists, writeFileAtomic } from './atomic-file';
import { dayKey, startOfDay } from './day-boundary';
import type { CaptureSettingsValue } from './capture-settings-gate';
import type {
  IdlePolicy,
  TimeEntry,
  TrackedProject,
  TrackedTask,
} from './api-client';

const FILE_NAME = 'offline-cache.json';

/** The file is there but can't be read now — held by antivirus, a disk error. */
const UNREADABLE = Symbol('unreadable');
/** How often an unreadable file is tried again. */
const UNREADABLE_RETRY_MS = 5_000;

/**
 * How long capture may act on settings it cannot confirm. Tracking time
 * has no such limit — somebody away from a connection for weeks should
 * still get their hours — but these settings say whether a person's
 * screen may be photographed, and an admin who switches that off is owed
 * an upper bound. See docs/adr/0025-...
 */
export const CAPTURE_TRUST_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** Totals for one local day, so a new day starts from zero rather than yesterday. */
export interface CachedToday {
  /** `YYYY-MM-DD`, in the device's own time zone. */
  day: string;
  workedSeconds: number;
  deviceSeconds: number;
  projects: { projectId: string; seconds: number }[];
}

/** The last answer the server gave to everything the agent needs. */
export interface OfflineCacheState {
  /** Whose answers these are. A different device's are not this one's to show. */
  deviceId: string | null;
  /** When the server last answered anything at all. */
  lastContactAt: string | null;
  projectsEnabled: boolean | null;
  projects: TrackedProject[] | null;
  /** Keyed by Project — in practice only the one the timer last ran against. */
  tasks: Record<string, TrackedTask[]>;
  captureSettings: CaptureSettingsValue | null;
  idlePolicy: IdlePolicy | null;
  /** The entry believed to be running, so a restart offline can still stop it. */
  runningEntry: TimeEntry | null;
  /** When that entry was last known to be running — the crash prompt's anchor. */
  runningSeenAt: string | null;
  /** The last `workedSeconds` reported, carried forward offline rather than reset to zero. */
  workedSeconds: number | null;
  workedSecondsAt: string | null;
  today: CachedToday | null;
  /** How far the server's clock is ahead of this machine's — see `ServerClock`. */
  serverClockOffsetMs: number | null;
}

function emptyState(): OfflineCacheState {
  return {
    deviceId: null,
    lastContactAt: null,
    projectsEnabled: null,
    projects: null,
    tasks: {},
    captureSettings: null,
    idlePolicy: null,
    runningEntry: null,
    runningSeenAt: null,
    workedSeconds: null,
    workedSecondsAt: null,
    today: null,
    serverClockOffsetMs: null,
  };
}

/** `YYYY-MM-DD` for `at` in the machine's own time zone, never UTC. */
export function localDay(at: Date): string {
  const month = String(at.getMonth() + 1).padStart(2, '0');
  const day = String(at.getDate()).padStart(2, '0');
  return `${at.getFullYear()}-${month}-${day}`;
}

/**
 * What the agent knows when nobody can tell it anything. Without it the
 * app reached the logged-in screen, failed its first request and stopped
 * setting itself up: no projects, no clock, and a play button that did
 * nothing (docs/adr/0025-...).
 *
 * A plain JSON file rather than a row in `offline-queue.db`: that queue
 * holds things waiting to be *sent*, drained as they land; this is the
 * last thing *received*, overwritten in place. Unencrypted, since project
 * names are on screen all day and it holds no credential. Tied to a
 * `deviceId`, so re-pairing as somebody else reads as an empty cache.
 */
export class OfflineCache {
  private state: OfflineCacheState | null = null;
  /** Changes made while the file can't be read, or null when it can. */
  private unsaved: Partial<OfflineCacheState> | null = null;
  private nextReadAt = 0;
  /**
   * Hours finished while the file couldn't be read. Today's total held
   * meanwhile started from nothing, so these go on top of the file's total
   * rather than replace it — unless the server has given a total since.
   */
  private workedMeanwhile: { projectId: string | null; seconds: number }[] = [];
  private serverTodayMeanwhile = false;
  private addingWorked = false;

  constructor(
    private readonly userDataDir: string,
    private readonly now: () => Date = () => new Date(),
    /**
     * Stamps `runningSeenAt`, which can become a stop's end time (crash
     * recovery ends an entry where the app was last seen), so main passes
     * the server's clock — see `ServerClock`.
     */
    private readonly serverNow: () => Date = now,
  ) {}

  private get filePath(): string {
    return join(this.userDataDir, FILE_NAME);
  }

  /**
   * The cache as it stands — never throws. A file that is there but can't
   * be read is never treated as empty: it is left alone, changes made
   * meanwhile are held in memory, and it is tried again every few seconds.
   * Once it reads, those changes go on top of it and the two are saved.
   */
  read(): OfflineCacheState {
    if (this.state && (this.unsaved === null || this.now().getTime() < this.nextReadAt)) {
      return this.state;
    }
    const fromFile = this.readFile();
    if (fromFile === UNREADABLE) {
      this.nextReadAt = this.now().getTime() + UNREADABLE_RETRY_MS;
      if (!this.state) {
        console.warn('[offline-cache] cache-unreadable: kept on disk, trying again later');
        this.state = emptyState();
        this.unsaved = {};
      }
      return this.state;
    }
    const meanwhile = this.unsaved;
    this.unsaved = null;
    if (meanwhile === null) return (this.state = fromFile);
    console.warn('[offline-cache] cache-readable: merging changes made meanwhile');
    const worked = this.serverTodayMeanwhile ? [] : this.workedMeanwhile;
    this.workedMeanwhile = [];
    this.serverTodayMeanwhile = false;
    this.state = {
      ...fromFile,
      ...meanwhile,
      today: worked.length > 0 || !('today' in meanwhile) ? fromFile.today : meanwhile.today ?? null,
      tasks: { ...fromFile.tasks, ...(meanwhile.tasks ?? {}) },
    };
    this.write();
    for (const { projectId, seconds } of worked) this.addWorkedSeconds(projectId, seconds);
    return this.state;
  }

  /**
   * The file's cache, an empty one when there is no file, or UNREADABLE.
   * Garbled contents (only an older version's cut-short save leaves them)
   * are moved aside and kept, not written over.
   */
  private readFile(): OfflineCacheState | typeof UNREADABLE {
    let raw: Buffer | null;
    try {
      raw = readFileIfExists(this.filePath);
    } catch {
      return UNREADABLE;
    }
    if (raw === null) return emptyState();
    try {
      const parsed = JSON.parse(raw.toString('utf-8')) as Partial<OfflineCacheState>;
      // Field by field: an older build's file has fewer keys, and a
      // missing one must read as "not known", not reach a caller as
      // undefined.
      return { ...emptyState(), ...parsed, tasks: parsed.tasks ?? {} };
    } catch {
      const aside = `${this.filePath}.set-aside-${this.now().getTime()}`;
      try {
        renameSync(this.filePath, aside);
      } catch {
        // Can't move it: leave it alone and try again, rather than write over it.
        return UNREADABLE;
      }
      console.warn(`[offline-cache] the cache could not be parsed; moved to ${aside}`);
      return emptyState();
    }
  }

  /** The cache, but only if it belongs to `deviceId`; anything else is discarded. */
  readFor(deviceId: string): OfflineCacheState {
    const state = this.read();
    if (state.deviceId !== null && state.deviceId !== deviceId) {
      this.state = { ...emptyState(), deviceId };
      this.write();
      return this.state;
    }
    if (state.deviceId === null) this.remember({ deviceId });
    return this.read();
  }

  /** Merges `patch` into the cache and writes it. */
  remember(patch: Partial<OfflineCacheState>): void {
    this.state = { ...this.read(), ...patch };
    if (this.unsaved !== null) this.unsaved = { ...this.unsaved, ...patch };
    this.write();
  }

  /** Records that the server answered just now. */
  rememberContact(): void {
    this.remember({ lastContactAt: this.now().toISOString() });
  }

  /** The tasks for one Project, left alongside whatever other Project's are held. */
  rememberTasks(projectId: string, tasks: TrackedTask[]): void {
    this.remember({ tasks: { ...this.read().tasks, [projectId]: tasks } });
  }

  /**
   * The organisation's day boundary, or null until one has been heard —
   * the server counts every day from it, so this must too.
   */
  private get zone(): string | null {
    return this.read().idlePolicy?.timezone ?? null;
  }

  /** Totals stamped with the day they describe — see `todayTotals`. */
  rememberToday(totals: Omit<CachedToday, 'day'>): void {
    if (this.unsaved !== null && !this.addingWorked) this.serverTodayMeanwhile = true;
    this.remember({ today: { ...totals, day: dayKey(this.now(), this.zone) } });
  }

  /**
   * Withholds a stamp that is not today's: yesterday's hours shown on a
   * new morning are worse than showing nothing.
   */
  todayTotals(): CachedToday | null {
    const today = this.read().today;
    return today?.day === dayKey(this.now(), this.zone) ? today : null;
  }

  /**
   * Folds a stretch finished with no connection into the day's totals.
   * `rememberToday` only writes what the server reported, so an hour
   * worked offline was invisible to it — which showed the moment the
   * machine was switched off and on again, as a day where it never
   * happened. Additive: when the queued hours land, the server's own
   * total overwrites this, so nothing here survives as a double count.
   */
  addWorkedSeconds(projectId: string | null, seconds: number): void {
    if (seconds <= 0) return;
    this.read();
    if (this.unsaved !== null) this.workedMeanwhile.push({ projectId, seconds });
    // A stretch finished after midnight starts the new day rather than
    // inflating the old one.
    const base = this.todayTotals() ?? {
      workedSeconds: 0,
      deviceSeconds: 0,
      projects: [],
    };
    const known = projectId !== null &&
      base.projects.some((project) => project.projectId === projectId);
    this.addingWorked = true;
    try {
      this.rememberTotals(base, projectId, seconds, known);
    } finally {
      this.addingWorked = false;
    }
  }

  private rememberTotals(
    base: Omit<CachedToday, 'day'>,
    projectId: string | null,
    seconds: number,
    known: boolean,
  ): void {
    this.rememberToday({
      workedSeconds: base.workedSeconds + seconds,
      deviceSeconds: base.deviceSeconds + seconds,
      projects:
        projectId === null
          ? base.projects
          : known
            ? base.projects.map((project) =>
                project.projectId === projectId
                  ? { ...project, seconds: project.seconds + seconds }
                  : project,
              )
            : [...base.projects, { projectId, seconds }],
    });
  }

  /**
   * The day's worked seconds with nobody to ask: the last figure the server
   * gave plus the time since, but only while that figure is still today's.
   * It counts open entries from their own starts, so carrying it into a new
   * morning put the whole of yesterday on today's clock. Past midnight the
   * running entry's own share of today stands in for it.
   */
  projectedWorkedSeconds(entry: TimeEntry | null): number {
    const now = this.now();
    const state = this.read();
    const at = state.workedSecondsAt ? new Date(state.workedSecondsAt) : null;
    if (
      at !== null &&
      state.workedSeconds !== null &&
      dayKey(at, this.zone) === dayKey(now, this.zone)
    ) {
      const since = entry
        ? Math.max(0, Math.floor((now.getTime() - at.getTime()) / 1000))
        : 0;
      return state.workedSeconds + since;
    }
    if (!entry) return 0;
    const from = Math.max(
      Date.parse(entry.startedAt),
      startOfDay(now, this.zone).getTime(),
    );
    return Math.max(0, Math.floor((now.getTime() - from) / 1000));
  }

  /**
   * Records that the timer believed to be running still is. Crash
   * recovery measures its gap from `runningSeenAt`, so it has to mean
   * "the app was alive", a local fact — written only on a server answer,
   * an outage looked exactly like a crash and an hour of offline work was
   * ended where the connection dropped. A no-op when nothing is running,
   * which would resurrect an already-settled gap.
   */
  touchRunning(): void {
    if (!this.read().runningEntry) return;
    this.remember({ runningSeenAt: this.serverNow().toISOString() });
  }

  /** Notes the entry believed to be running, and that it was alive just now. */
  rememberRunning(entry: TimeEntry | null): void {
    this.remember({
      runningEntry: entry,
      runningSeenAt: entry ? this.serverNow().toISOString() : null,
    });
  }

  /** How long since the server last answered, or `null` if it never has. */
  silentForMs(): number | null {
    const last = this.read().lastContactAt;
    if (!last) return null;
    // Clamped: a backwards clock must not read as fresher than fresh.
    return Math.max(0, this.now().getTime() - new Date(last).getTime());
  }

  /** `true` before the first contact ever: no settings yet, so nothing to act on. */
  captureTrustExpired(): boolean {
    const silent = this.silentForMs();
    return silent === null || silent > CAPTURE_TRUST_WINDOW_MS;
  }

  /**
   * Whether settings it *had* went stale, as opposed to never having had
   * any — only the first is worth announcing. The second is the few
   * seconds before the first poll of every launch, and saying so put
   * "paused until Hi Day can be reached" next to "Synced just now".
   */
  captureTrustLapsed(): boolean {
    const silent = this.silentForMs();
    return silent !== null && silent > CAPTURE_TRUST_WINDOW_MS;
  }

  /** Forgets everything — a sign-out, so none of it is this machine's to keep. */
  clear(): void {
    this.state = emptyState();
    this.workedMeanwhile = [];
    this.serverTodayMeanwhile = false;
    // Signing out is meant to replace the file, readable or not.
    this.unsaved = null;
    this.write();
  }

  private write(): void {
    // Never over a file that couldn't be read: it may hold the running timer.
    if (this.unsaved !== null) return;
    try {
      mkdirSync(this.userDataDir, { recursive: true });
      writeFileAtomic(this.filePath, JSON.stringify(this.state));
    } catch {
      // A full or read-only disk must not take the app down with it; the
      // in-memory copy still serves this session.
    }
  }
}

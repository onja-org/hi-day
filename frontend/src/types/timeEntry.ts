import type { InputCounts } from "./inputCounts";
import type { ApiResult } from "./api";
import type { ProjectColour } from "./project";

export type TimeEntrySource = "web" | "agent" | "mobile" | "manual";

/** What kind of time an entry holds, as opposed to where it was tracked.
 * `idle` is a stretch kept as its own entry instead of being deleted. */
export type TimeEntryType = "normal" | "idle" | "resumed" | "manual";

export type TimeEntry = {
  id: string;
  membershipId: string;
  /** null when the organisation doesn't track time against Projects. */
  projectId: string | null;
  taskId: string | null;
  startedAt: string;
  endedAt: string | null;
  source: TimeEntrySource;
  deviceId: string | null;
  /**
   * Non-null while the entry has an open pause span — the instant that
   * pause began. The elapsed-time display freezes at that instant rather
   * than continuing to tick.
   */
  pausedAt: string | null;
  /** Total seconds paused so far, across every *closed* pause span. */
  pausedSeconds: number;
};

/** A phone's position at a start or stop, and the Job site it fell in. */
export type LocationStamp = {
  latitude: number;
  longitude: number;
  accuracyMeters: number;
  jobSiteName: string | null;
};

export type PauseSpan = {
  pausedAt: string;
  /** null while this particular span is still open (currently paused). */
  resumedAt: string | null;
};

export type TimeEntryListItem = TimeEntry & {
  projectName: string | null;
  projectColour: ProjectColour | null;
  taskName: string | null;
  /** null while the entry is still running. */
  durationSeconds: number | null;
  memberName: string | null;
  memberEmail: string | null;
  type: TimeEntryType;
  /** Keyboard/mouse activity across the entry, 0-100, or null when nothing
   * measured it — which is not the same as 0%. */
  activePercentage: number | null;
  /**
   * How much of the entry an activity sample actually covers, against how
   * much could have been measured. They diverge when Record activity was
   * switched on part-way through, an agent dropped out mid-entry, or the
   * entry's times were edited outward — cases where a bare percentage would
   * read as a claim about the whole entry. Optional so a response from a
   * backend that predates them reads as "no qualifier to show".
   */
  activityCoveredSeconds?: number | null;
  activityMeasurableSeconds?: number | null;
  /** Keystrokes, clicks and pointer travel over the measured part of the
   * entry; null when not available. */
  inputCounts?: InputCounts | null;
  /**
   * Seconds at the start of this entry that were idle time the person chose
   * to keep when the desktop app asked. Pairs with `type: "resumed"`, which
   * says *that* it happened where this says how much. Optional so a
   * response from a backend that predates it reads as "none folded in".
   */
  idleSeconds?: number | null;
  /**
   * How long after the time it claims the server first heard of this
   * entry's time, or null when it heard in good time. Set for desktop time
   * tracked offline, and for times sent straight to the API with a device
   * token, which the server can't tell apart. Shown so an admin can
   * look, not as proof of anything. Optional so a response from a backend
   * that predates it reads as "heard in good time".
   */
  reportedLateSeconds?: number | null;
  /**
   * Why Hi Day ended this entry when the person did not — "idle", "sleep",
   * "daily_limit", "no_contact", "page_no_contact"… — or null when the
   * person stopped it. Optional so a response from a backend that predates
   * it reads as "stopped by the person".
   */
  stopReason?: string | null;
  /**
   * Whether activity is recorded for this entry's member right now. Lets a
   * null `activePercentage` say *why* it is blank — "Activity not recorded"
   * rather than a bare dash — without claiming 0%. Optional so a response
   * from a backend that predates the setting reads as "recorded".
   */
  activityRecorded?: boolean;
  /** Where the phone was when the timer started and stopped, or null.
   * Optional so a backend that predates phone location reads as none. */
  startLocation?: LocationStamp | null;
  stopLocation?: LocationStamp | null;
  /** Whether the viewer can edit *and split* this entry — admin only. */
  canEdit: boolean;
  /** Whether the viewer can delete it — their own always, anyone's if an
   * admin. Deliberately wider than `canEdit`. */
  canDelete: boolean;
  /** Every pause span on this entry, oldest first. */
  pauses: PauseSpan[];
};

export type GetTimeEntriesResult =
  | { ok: true; entries: TimeEntryListItem[] }
  | { ok: false; message: string };

export type CurrentTimeEntry = {
  /** The web's own running timer — never a desktop's. */
  entry: TimeEntry | null;
  /** A timer running on one of the person's devices. Pins which Project the
   * web may start; never controlled from here. */
  elsewhere: TimeEntry | null;
  now: string;
  /** Present on the one poll that ends a timer for crossing a limit. */
  limitReached?: { kind: "daily" | "weekly"; limitHours: number };
  /** The web timer the server stopped while this page was quiet, until the
   * person answers or a timer starts some other way. Optional so a backend
   * that predates it reads as "nothing to ask". */
  cutWhileAway?: CutWhileAway | null;
};

/** "Your timer stopped while Hi Day lost contact with this page" (ADR-0028). */
export type CutWhileAway = {
  entryId: string;
  startedAt: string;
  /** Where the timer was stopped: the page's last contact. */
  endedAt: string;
  projectId: string | null;
  taskId: string | null;
  /** The server's clock as it asked. Discard starts again from the first one
   * the page saw, so it's sent back with the answer. */
  returnedAt: string;
  /** Keep and Discard are offered only on the day the timer stopped; after
   * that the page only says what happened. */
  canKeep: boolean;
};

export type CutWhileAwayAnswer = "keep" | "discard";

export type GetCurrentTimeEntryResult =
  | { ok: true; data: CurrentTimeEntry }
  | { ok: false; message: string };

export type TimeEntryActionResult = ApiResult<
  { entry: TimeEntry },
  { runningEntry?: TimeEntry }
>;

export type TimeEntryFormInput = {
  /** Omit when the organisation doesn't track time against Projects. */
  projectId?: string;
  taskId?: string;
  /** Local `datetime-local` input values, converted to ISO before sending. */
  startedAt: string;
  endedAt: string;
  /** Omit to log for yourself — logging for someone else requires the
   * caller to be an org admin/manager, or a project-level manager. */
  membershipId?: string;
  /** Why the time was added by hand; kept in the audit log and the Manual
   * time edits report, same as an edit's or a deletion's. */
  reason?: string;
  /** Merge with the entries these times overlap instead of being refused. */
  merge?: boolean;
};

export type UpdateTimeEntryInput = {
  projectId?: string;
  taskId?: string | null;
  startedAt?: string;
  endedAt?: string;
  /** Why the entry was changed; kept in the audit log and the Manual time edits report. */
  reason?: string;
  /** Merge with the entries these times overlap instead of being refused. */
  merge?: boolean;
};

/** An entry a save ran into, as the server names it when refusing. */
export type OverlappingEntry = {
  id: string;
  projectName: string | null;
  startedAt: string;
  endedAt: string | null;
};

/** Why a save was refused for overlapping, and whether merging is offered.
 * `canMerge` is false when one of the entries is still running. */
export type OverlapConflict = {
  overlaps: OverlappingEntry[];
  canMerge: boolean;
};

export type CreateManualTimeEntryResult = ApiResult<
  { entry: TimeEntry },
  { overlap?: OverlapConflict }
>;

export type UpdateTimeEntryResult = ApiResult<
  { entry: TimeEntry },
  { overlap?: OverlapConflict }
>;

/** What a range is cut for: `remove` drops it, `split` keeps it as its own
 * entry between the time before and after it. */
export type CutMode = "remove" | "split";

/** Cutting a range returns every entry that remains, earliest first. */
export type CutTimeEntryRangeResult = ApiResult<{ entries: TimeEntry[] }>;

/** Delete returns no entry — the row is gone, and the only surviving
 * record of it is the backend's `time_entry.deleted` audit row. */
export type DeleteTimeEntryResult = ApiResult;

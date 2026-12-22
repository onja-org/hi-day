import type { CaptureHealth } from './app-capture-health';
import type { DesktopDevicePlatform } from './platform';
import type { ReminderSettings } from "./tracking-reminder";
import type { ActivitySample } from './activity-sampler';
import type { UrlSession } from './url-capture/session-types';
import type { SyncResponseBody } from './url-capture/sync-contract';
import type { TitleUnavailableReason } from './window-sample';
import type { StopReason } from './last-stop';

export interface HeartbeatCaptureReport {
  appCapture: CaptureHealth | null;
  urlCapture?: CaptureHealth | null;
  displaySession: string | null;
}

/** Said without the server address: nobody reading the login screen can act on a URL. */
/**
 * How long a device request waits before it counts as unreachable. A
 * refused connection rejects at once, but a network that has simply gone
 * never refuses anything, so without a deadline the socket waits as long
 * as the OS allows — minutes — and the cached answer only arrives once
 * the request returns. Fits inside the 15s poll cycle. Pairing is
 * excluded: somebody is waiting on it, and no cache can answer it.
 */
export const REQUEST_TIMEOUT_MS = 5_000;

const OFFLINE_LOGIN_MESSAGE =
  "Hi Day can't be reached. Logging in needs an internet connection.";

export interface StartPairingRequest {
  deviceFingerprint: string;
  platform: DesktopDevicePlatform;
  osVersion: string;
  hostname: string;
  appVersion: string;
}

export type StartPairingResult =
  | { ok: true; code: string; approvalUrl: string }
  | { ok: false; message: string };

export type PairingPollResult =
  | { status: 'pending' }
  | {
      status: 'approved';
      deviceId: string;
      deviceToken: string;
      /** Absent from a backend older than this field — see session-owner.ts's fallback. */
      userId?: string;
      organisationId?: string;
      email: string;
      name: string;
      organisationName: string;
    }
  | { status: 'expired' }
  | { status: 'error'; message: string };

interface StartPairingResponseBody {
  message?: string;
  code?: string;
  approvalUrl?: string;
}

interface PairingPollResponseBody {
  status?: 'pending' | 'approved' | 'expired';
  deviceId?: string;
  deviceToken?: string;
  userId?: string;
  organisationId?: string;
  email?: string;
  name?: string;
  organisationName?: string;
}

export interface TrackedProject {
  id: string;
  name: string;
  colour: string;
  client: string | null;
}

export interface TrackedTask {
  id: string;
  name: string;
  description: string | null;
  status: 'open' | 'closed';
  createdAt: string;
  updatedAt: string;
}

export interface TimeEntry {
  id: string;
  /** null when the organisation doesn't track time against Projects. */
  projectId: string | null;
  taskId: string | null;
  startedAt: string;
  endedAt: string | null;
  /** Non-null while the entry has an open pause span — see the pause/resume ADR. */
  pausedAt: string | null;
  /** Total seconds paused so far, across every *closed* pause span. */
  pausedSeconds: number;
}

/** One completed/running entry as the agent needs it — just enough to total by Project. */
/** Time worked beyond what the open entries cover; the live clock adds those. */
export interface CompletedTotals {
  workedSeconds: number;
  /** This device's own entries alone, on the same baseline. */
  deviceSeconds: number;
  projects: { projectId: string; seconds: number }[];
}

export interface TrackedEntry {
  id: string;
  projectId: string | null;
  durationSeconds: number | null;
}

export interface CurrentTimer {
  entry: TimeEntry | null;
  now: string;
  /**
   * The person's worked seconds across every device currently tracking,
   * counting wall-clock time two devices share only once (ADR-0022).
   * Optional here because an older server does not send it, and because
   * the offline fallback projects it forward rather than knowing it.
   */
  workedSeconds?: number;
  limitReached?: { kind: 'daily' | 'weekly'; limitHours: number };
  /**
   * When the organisation's day began, as an instant. Filled in by main,
   * never by the server: the renderer cannot reach `day-boundary.ts`
   * across the tsconfig boundary, and a number refreshed on every poll is
   * never more than one poll stale. Absent only before the first answer.
   */
  dayStartsAt?: string;
}

export type IdleHandling = 'off' | 'flag' | 'auto_subtract';

export type AppUrlTracking = "off" | "apps" | "apps_urls";

export type AllowedApps = "all" | "desktop_only" | "mobile_only";

export interface IdlePolicy {
  handling: IdleHandling;
  thresholdMinutes: number;
  /**
   * The organisation's own zone — the day boundary the server counts
   * from. Optional: a backend from before this shipped omits it, and the
   * agent falls back to the machine's own midnight (`day-boundary.ts`).
   */
  timezone?: string;
}

export interface CaptureSettings {
  windowTrackingEnabled: boolean;
  /**
   * Whether keyboard/mouse activity is measured at all — the organisation
   * default with this member's override applied. Optional: a backend from
   * before "Record activity" shipped omits it, and omission means on (see
   * CaptureSettingsGate.withDefaults).
   */
  activityTrackingEnabled?: boolean;
  /** The organisation default with this member's override applied. */
  appUrlTracking: AppUrlTracking;
  /** Likewise resolved. */
  allowedApps: AllowedApps;
  screenshotsEnabled: boolean;
  screenshotFrequencySeconds: number;
  screenshotRetentionDays: number;
  /** See docs/adr/0015-... — whether the passive disclosure banner should be shown. Informational only; never gates capture. */
  consent: { required: boolean };
  /** When to nudge someone who has not started their timer. */
  reminders: ReminderSettings;
  /** Where the web app lives, for the tray's dashboard item. */
  webAppUrl?: string;
}

/**
 * The wire shape for `POST /device/app-events` — deliberately omits
 * `title`/`titleUnavailableReason` when absent (`undefined`) rather than
 * sending an explicit `null`, matching the backend DTO's `@IsOptional()`
 * fields.
 */
export interface AppEventPayload {
  appName: string;
  title?: string;
  titleUnavailableReason?: TitleUnavailableReason;
  sampledAt: string;
}

export type TrackingResult<T> =
  | {
      ok: true;
      data: T;
      /**
       * The server did not answer this; the last answer it gave did. Set
       * only by the main process's cached reads, so the renderer can show
       * the figures as remembered rather than current.
       */
      fromCache?: boolean;
    }
  | {
      ok: false;
      message: string;
      runningEntry?: TimeEntry;
      unauthorized?: boolean;
      /**
       * The HTTP status, when the request actually reached the server.
       * Absent for a transport failure (server unreachable, DNS, TLS).
       * Lets a caller tell "the server rejected this and always will"
       * (4xx) apart from "try again later" — a distinction that matters
       * for anything on a retry loop, since a permanently-rejected
       * payload otherwise retries silently forever.
       */
      status?: number;
    };

/**
 * Whether the request never reached the server — no HTTP status, so
 * nothing was decided. The condition under which a cached answer may
 * stand in: there is nothing to serve from memory once the server has
 * actually said something.
 *
 * Narrower than `serverVerdict` on purpose, and not the question to ask
 * about a queued *write*. A 503 carries a status and still decides
 * nothing; reading it as an answer is what used to delete the hours
 * behind it.
 */
export function isTransportFailure<T>(result: TrackingResult<T>): boolean {
  return !result.ok && result.status === undefined && !result.unauthorized;
}

/** What the server decided about a request. */
export type ServerVerdict =
  /** It landed. */
  | 'accepted'
  /** Refused, and refused identically however many times it is asked. */
  | 'rejected'
  /** Nothing was decided — unreachable, overloaded, or asked to wait. */
  | 'undecided'
  /** The session is gone; nothing can be decided until somebody logs in. */
  | 'signedOut';

/**
 * The statuses that are a decision about the request itself: a malformed
 * or too-old payload (400), a work-time limit or a disabled day (403), a
 * Project or entry that is not there (404), a timer already running or an
 * end before its start (409), and the two neighbours nothing throws today
 * but a proxy might (410, 422).
 *
 * Deliberately an allowlist rather than "any 4xx". Hi Day is self-hosted
 * more often than not, and a reverse proxy, a captive portal or a WAF can
 * answer anything at all on the way to the backend. Mistaking one of
 * those for a verdict costs somebody their afternoon; retrying one that
 * really was final costs a queue that drains late and says so.
 */
const REJECTION_STATUSES = new Set([400, 403, 404, 409, 410, 422]);

export function serverVerdict<T>(result: TrackingResult<T>): ServerVerdict {
  if (result.ok) return 'accepted';
  if (result.unauthorized) return 'signedOut';
  if (result.status !== undefined && REJECTION_STATUSES.has(result.status)) {
    return 'rejected';
  }
  return 'undecided';
}

interface ErrorResponseBody {
  message?: string[] | string;
  runningEntry?: TimeEntry;
}

/**
 * Talks to the backend from the Electron *main* process, not the renderer.
 * The renderer's origin is file:// (or app://), which CORS_ORIGIN doesn't
 * allow — a fetch from the renderer would be blocked. Main-process requests
 * aren't subject to CORS.
 */
export class ApiClient {
  /**
   * `isOffline` puts the agent behind a wall without unplugging anything
   * (see `offlineSimulated`). In front of every `fetch` rather than in a
   * caller, since that is the only place that reproduces the real shape:
   * a transport failure, no HTTP status, everywhere at once.
   */
  private readonly resolveBaseUrl: () => string;

  constructor(
    /**
     * A function where the server can change while the app is running — a
     * self-hoster editing the Server URL on the login screen. Resolved per
     * request rather than captured, because this client is handed to the
     * uploaders, the queue and the tray at startup and rebuilding that
     * whole graph to change one string would be absurd.
     */
    baseUrl: string | (() => string),
    private readonly isOffline: () => boolean = () => false,
  ) {
    this.resolveBaseUrl = typeof baseUrl === 'function' ? baseUrl : () => baseUrl;
  }

  private get baseUrl(): string {
    return this.resolveBaseUrl();
  }

  private serverTimeListener:
    | ((serverNow: string, sentAtMs: number, receivedAtMs: number) => void)
    | null = null;

  /**
   * Told the server's `now` from every status answer, with when the request
   * left and when the answer came back — what `ServerClock` learns the
   * machine's clock offset from. One listener, set once by main.
   */
  onServerTime(
    listener: (serverNow: string, sentAtMs: number, receivedAtMs: number) => void,
  ): void {
    this.serverTimeListener = listener;
  }

  /** The shape a request that never reached the server resolves to. */
  private unreachable<T>(): TrackingResult<T> {
    return { ok: false, message: `Could not reach the server at ${this.baseUrl}.` };
  }

  /**
   * Starts the "log in via the web app" pairing flow (ADR-0009) — the
   * desktop never handles a password itself. The caller opens `approvalUrl`
   * in the system browser and polls `pollPairing` with the returned code.
   */
  async startPairing(request: StartPairingRequest): Promise<StartPairingResult> {
    if (this.isOffline()) return { ok: false, message: OFFLINE_LOGIN_MESSAGE };
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/device-pairing`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      });
    } catch {
      return { ok: false, message: OFFLINE_LOGIN_MESSAGE };
    }

    const body = (await response.json().catch(() => ({}))) as StartPairingResponseBody;

    if (!response.ok || !body.code || !body.approvalUrl) {
      return { ok: false, message: body.message ?? 'Could not start login.' };
    }

    return { ok: true, code: body.code, approvalUrl: body.approvalUrl };
  }

  async pollPairing(code: string): Promise<PairingPollResult> {
    if (this.isOffline()) {
      return { status: 'error', message: OFFLINE_LOGIN_MESSAGE };
    }
    let response: Response;
    try {
      response = await fetch(
        `${this.baseUrl}/device-pairing/${encodeURIComponent(code)}/status`,
      );
    } catch {
      return { status: 'error', message: OFFLINE_LOGIN_MESSAGE };
    }

    const body = (await response.json().catch(() => ({}))) as PairingPollResponseBody;

    if (!response.ok || !body.status) {
      return { status: 'error', message: 'Could not check login status.' };
    }

    if (body.status === 'approved') {
      if (
        !body.deviceId ||
        !body.deviceToken ||
        !body.email ||
        !body.name ||
        !body.organisationName
      ) {
        return { status: 'error', message: 'Could not finish logging in.' };
      }
      return {
        status: 'approved',
        deviceId: body.deviceId,
        deviceToken: body.deviceToken,
        userId: body.userId,
        organisationId: body.organisationId,
        email: body.email,
        name: body.name,
        organisationName: body.organisationName,
      };
    }

    return { status: body.status };
  }

  async logout(deviceToken: string): Promise<void> {
    if (this.isOffline()) return;
    try {
      await fetch(`${this.baseUrl}/devices/logout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${deviceToken}` },
      });
    } catch {
      // Best-effort: if the server is unreachable, the session is left to
      // expire naturally rather than blocking the user from logging out
      // locally.
    }
  }

  /**
   * Keeps `lastSeenAt` fresh so the Devices page's active/offline status
   * reflects a running app, not just a login. Best-effort: a missed
   * heartbeat shows this device offline until the next one lands.
   *
   * Also carries whether app capture works here, so a machine recording no
   * apps shows as such on the Devices page instead of just looking quiet.
   * A null `appCapture` (sources still starting) leaves the stored value be.
   *
   * A backend older than these fields rejects them outright
   * (`forbidNonWhitelisted`), which would stop `lastSeenAt` moving and show
   * every upgraded device offline — so a 400 is retried with the version
   * alone, and a desktop release need not wait for the backend's.
   */
  async heartbeat(
    deviceToken: string,
    appVersion: string,
    capture: HeartbeatCaptureReport = { appCapture: null, displaySession: null },
  ): Promise<boolean> {
    if (this.isOffline()) return false;
    const captureFields = {
      ...(capture.appCapture
        ? {
            appCaptureStatus: capture.appCapture.status,
            appCaptureDetail: capture.appCapture.detail,
          }
        : {}),
      ...(capture.urlCapture
        ? {
            urlCaptureStatus: capture.urlCapture.status,
            urlCaptureDetail: capture.urlCapture.detail,
          }
        : {}),
      ...(capture.displaySession ? { displaySession: capture.displaySession } : {}),
    };
    try {
      const response = await this.postHeartbeat(deviceToken, {
        appVersion,
        ...captureFields,
      });
      if (response.status === 400 && Object.keys(captureFields).length > 0) {
        return (await this.postHeartbeat(deviceToken, { appVersion })).ok;
      }
      return response.ok;
    } catch {
      return false;
    }
  }

  private postHeartbeat(
    deviceToken: string,
    body: Record<string, unknown>,
  ): Promise<Response> {
    return fetch(`${this.baseUrl}/devices/heartbeat`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${deviceToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  }

  /** Whether to offer a Project picker, or just a timer. */
  getProjectsSetting(
    deviceToken: string,
  ): Promise<TrackingResult<{ projectsEnabled: boolean }>> {
    return this.deviceRequest('GET', '/device/projects-setting', deviceToken);
  }

  listProjects(deviceToken: string): Promise<TrackingResult<TrackedProject[]>> {
    return this.deviceRequest('GET', '/device/projects', deviceToken);
  }

  listTasks(
    deviceToken: string,
    projectId: string,
  ): Promise<TrackingResult<{ tasks: TrackedTask[] }>> {
    return this.deviceRequest(
      'GET',
      `/device/projects/${projectId}/tasks`,
      deviceToken,
    );
  }

  startTimer(
    deviceToken: string,
    /** null when the organisation doesn't track time against Projects. */
    projectId: string | null,
    taskId: string | null,
    /** When start was really pressed, for a start made while offline. */
    startedAt?: string,
    /** This agent's id for the operation, so a replay is not a second start. */
    opId?: string,
    /**
     * Seconds of idle time this start is folding back in, when it is the
     * restart after an idle prompt answered with Keep. The server clamps it
     * to the span it actually records.
     */
    idleSeconds?: number,
  ): Promise<TrackingResult<TimeEntry>> {
    return this.deviceRequest(
      'POST',
      projectId === null
        ? '/device/time-entries/start'
        : `/device/projects/${projectId}/time-entries/start`,
      deviceToken,
      {
        ...(taskId ? { taskId } : {}),
        ...(startedAt ? { startedAt } : {}),
        ...(opId ? { opId } : {}),
        ...(idleSeconds ? { idleSeconds } : {}),
      },
    );
  }

  /**
   * Two ids because a switch writes two rows — it ends the running entry
   * and starts the next. Offline the same action is queued as a stop and a
   * start, and those carry these very ids, so a switch whose response was
   * lost replays into the rows it already wrote instead of a 409.
   */
  switchTimer(
    deviceToken: string,
    projectId: string | null,
    taskId: string | null,
    stopOpId?: string,
    startOpId?: string,
  ): Promise<TrackingResult<TimeEntry>> {
    return this.deviceRequest('POST', '/device/time-entries/switch', deviceToken, {
      ...(projectId ? { projectId } : {}),
      ...(taskId ? { taskId } : {}),
      ...(stopOpId ? { stopOpId } : {}),
      ...(startOpId ? { startOpId } : {}),
    });
  }

  /**
   * `endedAt`, when given, backdates the stop instead of using "now" — the
   * idle-discard flow uses this to end the entry at when the person
   * actually went idle, not when the agent/person acted on the prompt.
   */
  stopTimer(
    deviceToken: string,
    endedAt?: string,
    /** This agent's id for the operation, so a replay is not a second stop. */
    opId?: string,
    /** The entry this stop is about — see `StopTimeEntryDto.entryId`. */
    entryId?: string,
    /** Why Hi Day ended it, for the timesheet — see `StopReason`. */
    reason?: StopReason,
  ): Promise<TrackingResult<TimeEntry>> {
    return this.deviceRequest('POST', '/device/time-entries/stop', deviceToken, {
      ...(endedAt ? { endedAt } : {}),
      ...(opId ? { opId } : {}),
      ...(entryId ? { entryId } : {}),
      ...(reason ? { reason } : {}),
    });
  }

  async getCurrentTimer(deviceToken: string): Promise<TrackingResult<CurrentTimer>> {
    const sentAtMs = Date.now();
    const result = await this.deviceRequest<CurrentTimer>(
      'GET',
      '/device/time-entries/current',
      deviceToken,
    );
    if (result.ok && typeof result.data.now === 'string') {
      this.serverTimeListener?.(result.data.now, sentAtMs, Date.now());
    }
    return result;
  }

  pauseTimer(
    deviceToken: string,
    opId?: string,
    reason?: StopReason,
  ): Promise<TrackingResult<TimeEntry>> {
    // A pause ends the entry, so it carries an operation id exactly as a
    // stop does. Without one, a pause that landed with its response lost
    // replayed into a 404 and was reported as hours that could not be
    // saved — the one path that writes its record *before* asking.
    return this.deviceRequest('POST', '/device/time-entries/pause', deviceToken, {
      ...(opId ? { opId } : {}),
      ...(reason ? { reason } : {}),
    });
  }

  resumeTimer(deviceToken: string): Promise<TrackingResult<TimeEntry>> {
    return this.deviceRequest('POST', '/device/time-entries/resume', deviceToken, {});
  }

  syncUrlSessions(
    deviceToken: string,
    sessions: UrlSession[],
  ): Promise<TrackingResult<SyncResponseBody>> {
    return this.deviceRequest('POST', '/device/url-sessions/sync', deviceToken, {
      sessions,
    });
  }

  listEntriesBetween(
    deviceToken: string,
    from: string,
    to: string,
  ): Promise<TrackingResult<TrackedEntry[]>> {
    const query = `?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
    return this.deviceRequest('GET', `/device/time-entries${query}`, deviceToken);
  }

  getCompletedTotals(
    deviceToken: string,
    from: string,
    to: string,
  ): Promise<TrackingResult<CompletedTotals>> {
    const query = `?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
    return this.deviceRequest('GET', `/device/time-entries/totals${query}`, deviceToken);
  }

  postAppEvents(
    deviceToken: string,
    events: AppEventPayload[],
  ): Promise<TrackingResult<void>> {
    return this.deviceRequest('POST', '/device/app-events', deviceToken, {
      events,
    });
  }

  postActivitySamples(
    deviceToken: string,
    samples: ActivitySample[],
  ): Promise<TrackingResult<void>> {
    return this.deviceRequest('POST', '/device/activity-samples', deviceToken, {
      samples,
    });
  }

  getIdlePolicy(deviceToken: string): Promise<TrackingResult<IdlePolicy>> {
    return this.deviceRequest('GET', '/device/idle-policy', deviceToken);
  }

  getCaptureSettings(
    deviceToken: string,
  ): Promise<TrackingResult<CaptureSettings>> {
    return this.deviceRequest('GET', '/device/capture-settings', deviceToken);
  }

  requestScreenshotUploadUrl(
    deviceToken: string,
    capturedAt: string,
  ): Promise<TrackingResult<{ uploadUrl: string; storageKey: string }>> {
    return this.deviceRequest(
      'POST',
      '/device/screenshots/upload-url',
      deviceToken,
      { capturedAt },
    );
  }

  recordScreenshot(
    deviceToken: string,
    storageKey: string,
    capturedAt: string,
  ): Promise<TrackingResult<void>> {
    return this.deviceRequest('POST', '/device/screenshots', deviceToken, {
      storageKey,
      capturedAt,
    });
  }

  /**
   * A raw PUT straight to the presigned Wasabi URL — deliberately not
   * routed through `deviceRequest`, since this isn't a `/device/...` call
   * (no bearer token, no JSON body, no backend involved at all once the
   * URL has been issued — see docs/adr/0012-...).
   */
  async putScreenshot(uploadUrl: string, buffer: Buffer): Promise<boolean> {
    if (this.isOffline()) return false;
    try {
      const response = await fetch(uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'image/jpeg' },
        // A plain Uint8Array, not the Node `Buffer` subclass — TS's DOM
        // `BodyInit` type doesn't resolve `Buffer<ArrayBufferLike>` against
        // its overloads even though Buffer *is* structurally a Uint8Array.
        body: new Uint8Array(buffer),
      });
      if (!response.ok) {
        // The body is the only thing that names the cause —
        // SignatureDoesNotMatch, NoSuchBucket, "Request has expired".
        // Without it a failed upload is silent retries and no explanation.
        const detail = await response.text().catch(() => '');
        console.error(
          `[screenshot-upload] storage rejected the upload: ${response.status} ${detail.slice(0, 300)}`,
        );
      }
      return response.ok;
    } catch (error) {
      console.error('[screenshot-upload] could not reach storage:', error);
      return false;
    }
  }

  private async deviceRequest<T>(
    method: 'GET' | 'POST',
    path: string,
    deviceToken: string,
    body?: unknown,
  ): Promise<TrackingResult<T>> {
    if (this.isOffline()) return this.unreachable();
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        // An abort lands in the same `catch` as any transport failure:
        // no status, so the cache may answer.
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      // No `status`: the request never reached the server, so there is no
      // HTTP result to classify — always worth retrying.
      return { ok: false, message: `Could not reach the server at ${this.baseUrl}.` };
    }

    if (response.ok) {
      const data = (await response.json().catch(() => ({}))) as T;
      return { ok: true, data };
    }

    const errorBody = (await response.json().catch(() => ({}))) as ErrorResponseBody;
    const message = Array.isArray(errorBody.message)
      ? errorBody.message[0]
      : errorBody.message;
    return {
      ok: false,
      message: message ?? 'Something went wrong. Please try again.',
      runningEntry: errorBody.runningEntry,
      // DeviceSessionGuard returns exactly this status for a missing,
      // expired, or (the case this exists for) admin-revoked session —
      // never for a validation error or a genuinely transient failure, so
      // callers can safely treat this as "sign out locally right now"
      // rather than "retry next poll". Distinct from checking the message
      // string, which is just human-readable text, not a contract.
      unauthorized: response.status === 401,
      status: response.status,
    };
  }
}

/**
 * Why Hi Day, rather than the person, stopped the timer — in the words the
 * not-tracking reminder leads with. The names are the server's own
 * `STOP_REASONS`, which the timesheet shows admins.
 */
export type StopReason =
  | "idle"
  | "sleep"
  | "shutdown"
  | "app_quit"
  | "app_update"
  | "app_closed_unexpectedly"
  | "daily_limit"
  | "weekly_limit"
  | "app_not_allowed";

export interface StopFacts {
  reason: StopReason;
  /** For an idle stop: how long there had been no input. */
  idleMinutes?: number;
}

function because(stop: StopFacts): string {
  switch (stop.reason) {
    case "idle": {
      const minutes = Math.max(1, Math.round(stop.idleMinutes ?? 1));
      return `after ${minutes} minute${minutes === 1 ? "" : "s"} with no mouse or keyboard activity`;
    }
    case "sleep":
      return "when the computer went to sleep";
    case "shutdown":
      return "when the computer shut down or restarted";
    case "app_quit":
      return "when Hi Day was closed";
    case "app_update":
      return "when Hi Day restarted to install an update";
    case "app_closed_unexpectedly":
      return "when Hi Day closed unexpectedly";
    case "daily_limit":
      return "when you reached your daily work-time limit";
    case "weekly_limit":
      return "when you reached your weekly work-time limit";
    case "app_not_allowed":
      return "when your organisation stopped allowing time tracking from this app";
  }
}

/** `at` is already formatted as the person reads the time, e.g. "10:05". */
export function stopReasonMessage(stop: StopFacts, at: string): string {
  return `Your timer stopped at ${at} ${because(stop)}.`;
}

/**
 * Reading, a call, work on paper: all look idle. So an idle stop can be
 * taken back from the reminder, the gap flagged for admins as idle time
 * kept. Nothing else can: a limit or the allowed-apps setting is a rule,
 * and a sleep or a closed app was not work Hi Day saw.
 */
export function offersKeepFromReminder(stop: StopFacts): boolean {
  return stop.reason === "idle";
}

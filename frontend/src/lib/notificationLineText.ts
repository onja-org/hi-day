import type { AlertKind, NotificationLine } from "@/types/notifications";

/** "7h 05m", "45m", "0m", and whole hours as the tickets write them: "8h". */
export function formatAlertDuration(seconds: number): string {
  const minutes = Math.floor(Math.max(0, seconds) / 60);
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `${rest}m`;
  return rest === 0 ? `${hours}h` : `${hours}h ${String(rest).padStart(2, "0")}m`;
}

function utcDate(dateKey: string): Date {
  const [year, month, day] = dateKey.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day));
}

function format(dateKey: string, options: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", ...options }).format(utcDate(dateKey));
}

/** "Dec 14–20", or "Nov 30 – Dec 6" across a month end. */
export function weekRange(startKey: string): string {
  const end = new Date(utcDate(startKey).getTime() + 6 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const fromMonth = format(startKey, { month: "short" });
  const toMonth = format(end, { month: "short" });
  const fromDay = Number(startKey.slice(8));
  const toDay = Number(end.slice(8));
  return fromMonth === toMonth ? `${fromMonth} ${fromDay}–${toDay}` : `${fromMonth} ${fromDay} – ${toMonth} ${toDay}`;
}

const LABELS: Record<AlertKind, string> = {
  under_hours: "Less",
  over_hours: "More",
  non_work: "Non-work",
};

/**
 * The row's short coloured label — close in width, so every message starts
 * at the same point. Weekly alerts get a separate "Week" badge beside it
 * (see `isWeekly`); the filter chips and the email keep the full names.
 */
export function lineLabel(line: Pick<NotificationLine, "alert">): string {
  return LABELS[line.alert];
}

/** A weekly alert, marked with its own small "Week" badge. */
export function isWeekly(line: Pick<NotificationLine, "period">): boolean {
  return line.period === "weekly";
}

/** An hours alert for someone who tracked nothing at all that day or week. */
export function isNoTimeTracked(line: Pick<NotificationLine, "alert" | "workedSeconds">): boolean {
  return line.alert !== "non_work" && (line.workedSeconds ?? 0) === 0;
}

function shareOf(details: NonNullable<NotificationLine["details"]>): number {
  return details.trackedSeconds === 0 ? 0 : Math.round((details.nonWorkSeconds * 100) / details.trackedSeconds);
}

/** "a", "a and b", "a, b and c". */
function listOf(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/**
 * The row's message, written like a notification and different for each
 * case — no date, since the notification's title already names the day;
 * only a weekly alert names its week, as a morning can hold both:
 *
 * - "Tracked 5h 10m of the 8h expected — 2h 50m less."
 * - "Didn't track any time. 8h was expected."
 * - "Tracked 8h — 4h more than the 4h expected."
 * - "Spent 1h 40m (21% of their tracked time) on non-work apps and sites,
 *   mostly youtube.com (48m) and Steam (22m)."
 */
export function lineMessage(line: NotificationLine): string {
  if (line.alert === "non_work" && line.details) {
    const spent = `Spent ${formatAlertDuration(line.details.nonWorkSeconds)} (${shareOf(line.details)}% of their tracked time) on non-work apps and sites`;
    const top = line.details.top.map((item) => `${item.name} (${formatAlertDuration(item.seconds)})`);
    return top.length > 0 ? `${spent}, mostly ${listOf(top)}.` : `${spent}.`;
  }
  const when = line.period === "weekly" ? ` last week (${weekRange(line.periodStart)})` : "";
  const expected = formatAlertDuration(line.expectedSeconds ?? 0);
  const worked = formatAlertDuration(line.workedSeconds ?? 0);
  const gap = formatAlertDuration(line.gapSeconds);
  if (isNoTimeTracked(line)) return `Didn't track any time${when}. ${expected} was expected.`;
  if (line.alert === "under_hours") return `Tracked ${worked} of the ${expected} expected${when} — ${gap} less.`;
  return `Tracked ${worked}${when} — ${gap} more than the ${expected} expected.`;
}


/** Their team(s), after the message; "No team" when they have none. */
export function lineTeams(line: Pick<NotificationLine, "teamNames">): string {
  return line.teamNames.length > 0 ? line.teamNames.join(", ") : "No team";
}

/**
 * The button on hover: hours alerts open their Timesheet; non-work alerts
 * open the Apps & URLs report for that day, where the non-work time is.
 */
export function lineButton(line: Pick<NotificationLine, "alert" | "path" | "timesheetPath">): {
  label: string;
  href: string;
} {
  return line.alert === "non_work"
    ? { label: "View report", href: line.path }
    : { label: "View timesheet", href: line.timesheetPath };
}

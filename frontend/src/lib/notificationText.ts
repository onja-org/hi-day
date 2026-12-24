import { weekRange } from "./notificationLineText";
import type { AlertKind, NotificationLine, NotificationSummary } from "@/types/notifications";

/** The alerts in the order they're shown, each with its tag text and colour. */
export const ALERT_TAGS: { alert: AlertKind; tag: string; title: string }[] = [
  { alert: "under_hours", tag: "Worked less", title: "Worked less than expected" },
  { alert: "over_hours", tag: "Worked more", title: "Worked more than expected" },
  { alert: "non_work", tag: "Too much non-work time", title: "Too much non-work time" },
];

function dayLabel(dateKey: string, withYear = false): string {
  const [year, month, day] = dateKey.split("-").map(Number);
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    weekday: "short",
    month: "short",
    day: "numeric",
    ...(withYear ? { year: "numeric" } : {}),
  }).format(new Date(Date.UTC(year, month - 1, day)));
}

/** "Smart alerts · Mon, Dec 21" — what a notification is about. */
export function notificationTitle(summary: Pick<NotificationSummary, "dayKey">): string {
  return `Smart alerts · ${dayLabel(summary.dayKey)}`;
}

/** "6 people need a look", plus last week's dates on a week-start morning.
 * No date of its own: the title just above already names the day. */
export function notificationSubtitle(summary: Pick<NotificationSummary, "people" | "weekStartKey">): string {
  const people = `${summary.people} ${summary.people === 1 ? "person needs" : "people need"} a look`;
  return summary.weekStartKey ? `${people} · includes last week (${weekRange(summary.weekStartKey)})` : people;
}

/** The tags to show: one per alert anyone was caught by, in order. */
export function notificationTags(
  counts: Record<AlertKind, number>,
): { alert: AlertKind; text: string }[] {
  return ALERT_TAGS.filter((entry) => counts[entry.alert] > 0).map((entry) => ({
    alert: entry.alert,
    text: `${counts[entry.alert]} ${entry.tag}`,
  }));
}

/**
 * An opened notification's people, mixed: taking turns between alerts —
 * worked less, worked more, non-work, then last week's — the furthest off
 * first within each, so the first page shows every kind there is. Filters
 * narrow it to one.
 */
export function orderNotificationLines(lines: NotificationLine[]): NotificationLine[] {
  const groups = ALERT_TAGS.flatMap((entry) =>
    (["daily", "weekly"] as const).map((period) =>
      lines
        .filter((line) => line.alert === entry.alert && line.period === period)
        .sort((a, b) => b.gapSeconds - a.gapSeconds || a.name.localeCompare(b.name)),
    ),
  )
    // Yesterday's alerts before last week's in each turn.
    .sort((a, b) => Number(a[0]?.period === "weekly") - Number(b[0]?.period === "weekly"));
  const mixed: NotificationLine[] = [];
  for (let turn = 0; mixed.length < lines.length; turn += 1) {
    for (const group of groups) if (group[turn]) mixed.push(group[turn]);
  }
  return mixed;
}

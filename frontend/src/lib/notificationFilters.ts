import type { AlertKind, NotificationLine } from "@/types/notifications";

/** One kind of alert in a notification: which alert, for the day or the week. */
export type LineKind = `${AlertKind}:${NotificationLine["period"]}`;

export type LineFilterState = {
  /** `all`, or one kind of alert. */
  kind: LineKind | "all";
  unreadOnly: boolean;
};

export const DEFAULT_LINE_FILTER: LineFilterState = { kind: "all", unreadOnly: false };

/** The chips in the order they're offered: yesterday's alerts, then last week's. */
const KINDS: { kind: LineKind; alert: AlertKind; label: string }[] = [
  { kind: "under_hours:daily", alert: "under_hours", label: "Worked less" },
  { kind: "over_hours:daily", alert: "over_hours", label: "Worked more" },
  { kind: "non_work:daily", alert: "non_work", label: "Too much non-work time" },
  { kind: "under_hours:weekly", alert: "under_hours", label: "Worked less (last week)" },
  { kind: "over_hours:weekly", alert: "over_hours", label: "Worked more (last week)" },
];

export function lineKindOf(line: Pick<NotificationLine, "alert" | "period">): LineKind {
  return `${line.alert}:${line.period}`;
}

/** The filter chips worth showing: All, then each kind this notification has, with how many. */
export function lineFilterOptions(
  lines: NotificationLine[],
): { kind: LineKind | "all"; alert: AlertKind | null; label: string; count: number }[] {
  const present = KINDS.map((entry) => ({
    kind: entry.kind,
    alert: entry.alert,
    label: entry.label,
    count: lines.filter((line) => lineKindOf(line) === entry.kind).length,
  })).filter((entry) => entry.count > 0);
  return [{ kind: "all", alert: null, label: "All", count: lines.length }, ...present];
}

/** The rows a filter keeps, in the order they came. */
export function applyLineFilter(
  lines: NotificationLine[],
  filter: LineFilterState,
  isRead: (line: NotificationLine) => boolean,
): NotificationLine[] {
  return lines.filter(
    (line) => (filter.kind === "all" || lineKindOf(line) === filter.kind) && (!filter.unreadOnly || !isRead(line)),
  );
}

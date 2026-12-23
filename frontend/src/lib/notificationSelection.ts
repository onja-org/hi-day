import type { NotificationLine } from "@/types/notifications";

export type LineFilter = "all" | "none" | "read" | "unread";

/** Which rows a choice from the select menu picks. */
export function selectLines(lines: NotificationLine[], filter: LineFilter, isRead: (line: NotificationLine) => boolean): string[] {
  if (filter === "none") return [];
  return lines
    .filter((line) => filter === "all" || (filter === "read") === isRead(line))
    .map((line) => line.flagId);
}

/** The select-all checkbox: ticked, half-ticked, or empty. */
export function selectionState(selected: number, total: number): "none" | "some" | "all" {
  if (selected === 0 || total === 0) return "none";
  return selected >= total ? "all" : "some";
}

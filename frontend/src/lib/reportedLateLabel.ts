import { formatDuration } from "./formatDuration";
import type { TimeEntryListItem } from "@/types/timeEntry";

const TWO_DAYS_SECONDS = 2 * 24 * 60 * 60;

/**
 * How late the entry's time reached the server, e.g. "Reported 3h 5m
 * late", or null when it arrived in good time. Days past two, where hours
 * stop being easy to read.
 */
export function reportedLateLabel(
  entry: Pick<TimeEntryListItem, "reportedLateSeconds">,
): string | null {
  const seconds = entry.reportedLateSeconds;
  if (seconds === null || seconds === undefined || seconds <= 0) return null;

  const amount =
    seconds >= TWO_DAYS_SECONDS
      ? `${Math.round(seconds / (24 * 60 * 60))} days`
      : formatDuration(Math.max(1, Math.round(seconds / 60)));
  return `Reported ${amount} late`;
}

import { formatDuration } from "./formatDuration";
import type { TimeEntryListItem } from "@/types/timeEntry";

const TWO_DAYS_SECONDS = 2 * 24 * 60 * 60;

export const RECORDED_OFFLINE_LABEL = "Recorded offline";

/**
 * The "Recorded offline" tag for an entry whose time reached the server
 * late, with how late (e.g. "3h 5m"), or null when it arrived in good
 * time. Days past two, where hours stop being easy to read.
 */
export function recordedOffline(
  entry: Pick<TimeEntryListItem, "reportedLateSeconds">,
): { label: string; lateBy: string } | null {
  const seconds = entry.reportedLateSeconds;
  if (seconds === null || seconds === undefined || seconds <= 0) return null;

  const lateBy =
    seconds >= TWO_DAYS_SECONDS
      ? `${Math.round(seconds / (24 * 60 * 60))} days`
      : formatDuration(Math.max(1, Math.round(seconds / 60)));
  return { label: RECORDED_OFFLINE_LABEL, lateBy };
}

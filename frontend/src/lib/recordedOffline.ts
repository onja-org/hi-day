import { formatDuration } from "./formatDuration";
import type { TimeEntryListItem } from "@/types/timeEntry";

const TWO_DAYS_SECONDS = 2 * 24 * 60 * 60;

export const RECORDED_OFFLINE_LABEL = "Recorded offline";

/**
 * The "Recorded offline" tag for an entry whose time reached the server
 * late, with how late (e.g. "3h 5m") and why, or null when it arrived in
 * good time. Days past two, where hours stop being easy to read. On the web
 * the only late time is a stretch Hi Day lost contact with the page for,
 * which the person then said they were working through.
 */
export function recordedOffline(
  entry: Pick<TimeEntryListItem, "reportedLateSeconds"> &
    Partial<Pick<TimeEntryListItem, "source">>,
): { label: string; lateBy: string; explanation: string } | null {
  const seconds = entry.reportedLateSeconds;
  if (seconds === null || seconds === undefined || seconds <= 0) return null;

  const lateBy =
    seconds >= TWO_DAYS_SECONDS
      ? `${Math.round(seconds / (24 * 60 * 60))} days`
      : formatDuration(Math.max(1, Math.round(seconds / 60)));
  const explanation =
    entry.source === "web"
      ? `Hi Day lost contact with this web timer for ${lateBy}, and the person said they were working during that time. Worth checking against activity.`
      : `This time reached the server ${lateBy} after it happened: the desktop app was offline, or an idle prompt was answered late. Worth checking against screenshots and activity.`;
  return { label: RECORDED_OFFLINE_LABEL, lateBy, explanation };
}

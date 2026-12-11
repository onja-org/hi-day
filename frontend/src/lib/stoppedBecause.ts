import type { TimeEntryListItem } from "@/types/timeEntry";

export const STOPPED_BY_HI_DAY_LABEL = "Stopped by Hi Day";

const REASONS: Record<string, string> = {
  idle: "No mouse or keyboard activity",
  sleep: "The computer went to sleep",
  shutdown: "The computer shut down or restarted",
  app_quit: "Hi Day was closed",
  app_update: "Hi Day restarted to install an update",
  app_closed_unexpectedly: "Hi Day closed unexpectedly",
  daily_limit: "Daily work-time limit reached",
  weekly_limit: "Weekly work-time limit reached",
  app_not_allowed: "Tracking from this app no longer allowed",
  no_contact: "No contact from the device for 30 minutes",
  page_no_contact: "The web page stopped checking in for 30 minutes",
};

/**
 * The "Stopped by Hi Day" tag for an entry Hi Day ended rather than the
 * person, with why, so an admin can answer "why did my timer stop?" from
 * the timesheet. Null when the person stopped it. A reason from a newer
 * backend still gets the tag, with no wording, rather than being hidden.
 */
export function stoppedBecause(
  entry: Pick<TimeEntryListItem, "stopReason">,
): { label: string; reason: string | null } | null {
  const stopReason = entry.stopReason;
  if (!stopReason) return null;
  return { label: STOPPED_BY_HI_DAY_LABEL, reason: REASONS[stopReason] ?? null };
}

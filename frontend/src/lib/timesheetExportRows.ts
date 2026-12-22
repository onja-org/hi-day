import { formatElapsed } from "@/lib/formatElapsed";
import type { TimeEntryListItem } from "@/types/timeEntry";
import { entryProjectName } from "@/lib/entryProjectDisplay";

/** Shared so the CSV and the PDF can't drift apart. The CSV appends a
 * "Time zone" column; the PDF names the zone once in its title instead. */
export const TIMESHEET_EXPORT_HEADER = [
  "Date",
  "Member",
  "Project",
  "Task",
  "Start",
  "End",
  "Duration",
  "Paused (min)",
  "Source",
];

function formatDateTime(iso: string | null, zone: string): string {
  if (!iso) return "";
  return new Date(iso).toLocaleString([], { timeZone: zone });
}

/** The header, without its Project column when Projects are off. */
export function timesheetExportHeader(projectsEnabled = true): string[] {
  return projectsEnabled ? TIMESHEET_EXPORT_HEADER : TIMESHEET_EXPORT_HEADER.filter((name) => name !== "Project");
}

/** Whose time a row is: read from the entry itself, never from the viewer,
 * so a team export names each row's own member. Falls back to the email
 * when the member has no name, as the report's screen does. */
function memberLabel(entry: TimeEntryListItem): string {
  return entry.memberName ?? entry.memberEmail ?? "";
}

/** One row per entry, every time read in `zone` so an export matches the
 * screen it came from. */
export function timesheetExportRows(
  entries: TimeEntryListItem[],
  zone: string,
  projectsEnabled = true,
): string[][] {
  return entries.map((entry) => [
    new Date(entry.startedAt).toLocaleDateString([], { timeZone: zone }),
    memberLabel(entry),
    ...(projectsEnabled ? [entryProjectName(entry)] : []),
    entry.taskName ?? "",
    formatDateTime(entry.startedAt, zone),
    entry.endedAt ? formatDateTime(entry.endedAt, zone) : "In progress",
    entry.durationSeconds === null
      ? ""
      : formatElapsed(entry.durationSeconds * 1000),
    String(Math.round(entry.pausedSeconds / 60)),
    entry.source,
  ]);
}

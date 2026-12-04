import { mergeRepeatedFirstCells } from "@/lib/mergeRepeatedFirstCells";
import { describeTimezone, detectTimezone } from "@/lib/timezone";
import {
  timesheetExportHeader,
  timesheetExportRows,
} from "@/lib/timesheetExportRows";
import { toPdfBlob } from "@/lib/toPdfBlob";
import type { TimeEntryListItem } from "@/types/timeEntry";

/**
 * mm — Member, Project and Task hold free text that can be one long unbroken word,
 * which left on autoTable's "auto" width would squeeze every other column
 * to a sliver. See `toPdfBlob`.
 */
const WIDE_COLUMN_WIDTHS = { 1: 30, 2: 34, 3: 34 };
/** With Projects off the Project column is gone, leaving Member and Task to pin. */
const WIDE_COLUMN_WIDTHS_WITHOUT_PROJECTS = { 1: 30, 2: 34 };

/**
 * The same rows as the CSV, with each date written once beside that day's
 * entries, and the zone named once in the title rather than repeated down a
 * column — appended here rather than left to callers
 * so a PDF can't be produced that doesn't say which clock it is on.
 */
export function entriesToPdf(
  title: string,
  entries: TimeEntryListItem[],
  zone: string = detectTimezone(),
  projectsEnabled = true,
): Blob {
  return toPdfBlob(
    `${title} — times in ${describeTimezone(zone)}`,
    timesheetExportHeader(projectsEnabled),
    mergeRepeatedFirstCells(timesheetExportRows(entries, zone, projectsEnabled)),
    projectsEnabled ? WIDE_COLUMN_WIDTHS : WIDE_COLUMN_WIDTHS_WITHOUT_PROJECTS,
  );
}

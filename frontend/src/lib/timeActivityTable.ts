import { buildTimeActivityRows } from "@/lib/buildTimeActivityRows";
import { timeActivityColumns } from "@/lib/timeActivityReportConfig";
import type { IdleMember } from "@/types/idleMember";
import type { WeekStart } from "@/types/organisation";
import type { ReportTableColumn, ReportTableRow } from "@/types/reportTable";
import type { MembershipTeamNames, TimeActivityGrouping } from "@/types/timeActivityGrouping";
import type { TimeEntryListItem } from "@/types/timeEntry";

/**
 * Groupings whose innermost rows name their member in the first column — on
 * screen an indented row under a date, project or team. Flattened into a
 * file, that name would sit under the first column's own header, so the
 * file gives it a Member column of its own. "None" and "Member" already
 * head their first column "Member".
 */
const MEMBER_NESTED_UNDER: TimeActivityGrouping[] = ["day", "week", "project", "team"];

/** Groupings that are a date with one level of rows beneath it. */
const DATE_GROUPINGS: TimeActivityGrouping[] = ["day", "week"];

/** Fixed wide in the PDF, so names have room and keep clear of the Project column. */
const MEMBER_COLUMN: ReportTableColumn = { key: "member", header: "Member", pdfWidth: 45 };

/** Moves each innermost row's name into its own Member cell, on that same row. */
function withMemberCells(rows: ReportTableRow[]): ReportTableRow[] {
  return rows.map((row) =>
    row.subRows
      ? { ...row, subRows: withMemberCells(row.subRows) }
      : { ...row, cells: { ...row.cells, date: "", member: row.cells.date } },
  );
}

/**
 * Each date's own row first — everyone's time on it added up, as on screen,
 * with no member — then one row per member under it, each carrying that date
 * itself: a plain list the PDF can merge by date. A row's figures stay its
 * own: only its date (from the group it sat in) and its name (from its own
 * first cell) move.
 */
function memberRowsByDate(rows: ReportTableRow[]): ReportTableRow[] {
  return rows.flatMap(({ subRows = [], ...group }) => [
    group,
    ...subRows.map((row) => ({
      ...row,
      cells: { ...row.cells, date: group.cells.date, member: row.cells.date },
    })),
  ]);
}

/** The Time and activity table as grouped on screen, for the PDF export and attachment.
 * `mergeFirstColumn` tells the PDF to write each date once beside its rows. */
export function timeActivityTable(
  entries: TimeEntryListItem[],
  grouping: TimeActivityGrouping,
  teamNames: MembershipTeamNames,
  idleMembers: IdleMember[],
  weekStart: WeekStart,
  projectsEnabled: boolean,
  zone?: string,
): { columns: ReportTableColumn[]; rows: ReportTableRow[]; mergeFirstColumn: boolean } {
  const columns = timeActivityColumns(grouping, projectsEnabled);
  const rows = buildTimeActivityRows(entries, grouping, { sumDates: false, teamNames, idleMembers, weekStart, zone });
  if (!MEMBER_NESTED_UNDER.includes(grouping)) return { columns, rows, mergeFirstColumn: false };
  const [first, ...rest] = columns;
  const byDate = DATE_GROUPINGS.includes(grouping);
  return {
    columns: [first, MEMBER_COLUMN, ...rest],
    rows: byDate ? memberRowsByDate(rows) : withMemberCells(rows),
    mergeFirstColumn: byDate,
  };
}

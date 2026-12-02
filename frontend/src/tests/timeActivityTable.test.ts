import { describe, expect, it } from "vitest";
import { flattenReportRows } from "@/lib/flattenReportRows";
import { timeActivityTable } from "@/lib/timeActivityTable";
import type { TimeActivityGrouping } from "@/types/timeActivityGrouping";
import type { TimeEntryListItem } from "@/types/timeEntry";

function entry(overrides: Partial<TimeEntryListItem>): TimeEntryListItem {
  return {
    id: "e1",
    membershipId: "m1",
    projectId: "p1",
    taskId: null,
    startedAt: "2026-09-28T09:00:00Z",
    endedAt: "2026-09-28T10:00:00Z",
    source: "web",
    deviceId: null,
    pausedAt: null,
    pausedSeconds: 0,
    projectName: "Alpha",
    projectColour: "blue",
    taskName: null,
    durationSeconds: 3600,
    memberName: "Annah",
    memberEmail: "annah@example.test",
    canEdit: false,
    canDelete: false,
    pauses: [],
    type: "normal",
    activePercentage: null,
    ...overrides,
  };
}

/** Two people on Sep 28 with different projects and hours, and one on Sep 29. */
const ENTRIES = [
  entry({ id: "a" }),
  entry({
    id: "b",
    membershipId: "m2",
    memberName: "Rinon",
    memberEmail: "rinon@example.test",
    projectId: "p2",
    projectName: "Beta",
    startedAt: "2026-09-28T11:00:00Z",
    endedAt: "2026-09-28T11:30:00Z",
    durationSeconds: 1800,
  }),
  entry({ id: "c", startedAt: "2026-09-29T09:00:00Z", endedAt: "2026-09-29T10:00:00Z" }),
];

/** The table as the PDF lays it out, before any date cells are merged. */
function table(grouping: TimeActivityGrouping, entries = ENTRIES) {
  const { columns, rows, mergeFirstColumn } = timeActivityTable(entries, grouping, new Map(), [], "monday", true, "UTC");
  return { ...flattenReportRows(columns, rows), mergeFirstColumn };
}

describe("timeActivityTable", () => {
  it("Date per day: the day's total first, as on screen, then one row per person with their own project and hours", () => {
    const { header, body } = table("day");

    expect(header).toEqual(["Date", "Member", "Project / Work order", "Team", "Regular hours", "Total hours", "Idle (%)", "Idle (hr)"]);
    const mon = body.filter((row) => row[0] === "Mon, Sep 28, 2026").map((row) => [row[1], row[2], row[5]]);
    expect(mon[0]).toEqual(["-", "Alpha, Beta", "01:30:00"]);
    expect(mon.slice(1)).toEqual(expect.arrayContaining([["Annah", "Alpha", "01:00:00"], ["Rinon", "Beta", "00:30:00"]]));
    expect(mon).toHaveLength(3);
    expect(body.filter((row) => row[0] === "Tue, Sep 29, 2026").map((row) => [row[1], row[5]])).toEqual([
      ["-", "01:00:00"],
      ["Annah", "01:00:00"],
    ]);
  });

  it("Date per week: names the week on each row, the week's total first", () => {
    const { header, body } = table("week");

    expect(header.slice(0, 2)).toEqual(["Date", "Member"]);
    expect(new Set(body.map((row) => row[0])).size).toBe(1);
    expect(body[0][1]).toBe("-");
    expect(body.slice(1).map((row) => row[1]).sort()).toEqual(["Annah", "Annah", "Rinon"]);
  });

  it.each<[TimeActivityGrouping, boolean]>([
    ["day", true],
    ["week", true],
    ["project", false],
    ["team", false],
    ["member", false],
    ["none", false],
  ])("%s: asks the PDF to merge the date cells: %s", (grouping, merged) => {
    expect(table(grouping).mergeFirstColumn).toBe(merged);
  });

  it.each<TimeActivityGrouping>(["project", "team"])("%s: innermost rows name their member in the Member column", (grouping) => {
    const { header, body } = table(grouping);
    const members = body.map((row) => row[header.indexOf("Member")]).filter((cell) => cell !== "-");

    expect(header[1]).toBe("Member");
    expect(members.sort()).toEqual(["Annah", "Annah", "Rinon"]);
  });

  it("falls back to the email when a member has no name", () => {
    const { body } = table("day", [entry({ memberName: null, memberEmail: "noname@example.test" })]);

    expect(body[1][1]).toBe("noname@example.test");
  });

  it.each<TimeActivityGrouping>(["none", "member"])("%s: leaves the table as it is, its first column already being Member", (grouping) => {
    const { header } = table(grouping);

    expect(header[0]).toBe("Member");
    expect(header.filter((name) => name === "Member")).toHaveLength(1);
  });
});

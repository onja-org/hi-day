import { describe, expect, it } from "vitest";
import { applyLineFilter, lineFilterOptions, lineKindOf } from "@/lib/notificationFilters";
import type { NotificationLine } from "@/types/notifications";

const line = (flagId: string, overrides: Partial<NotificationLine> = {}): NotificationLine => ({
  flagId,
  viewedAt: null,
  alert: "under_hours",
  period: "daily",
  periodStart: "2026-12-07",
  name: flagId,
  teamNames: [],
  workedSeconds: 0,
  expectedSeconds: 8 * 3600,
  details: null,
  gapSeconds: 8 * 3600,
  path: "/x",
  timesheetPath: "/t",
  ...overrides,
});

const LINES = [
  line("less-1"),
  line("less-2", { viewedAt: "2026-12-23T08:00:00Z" }),
  line("more", { alert: "over_hours" }),
  line("non-work", { alert: "non_work" }),
  line("less-week", { period: "weekly" }),
];
const isRead = (entry: NotificationLine) => entry.viewedAt !== null;

describe("lineKindOf", () => {
  it("tells the day's alert from the week's", () => {
    expect(lineKindOf(line("a"))).toBe("under_hours:daily");
    expect(lineKindOf(line("b", { period: "weekly" }))).toBe("under_hours:weekly");
  });
});

describe("lineFilterOptions", () => {
  it("offers All, then only the kinds present, with counts", () => {
    expect(lineFilterOptions(LINES).map((option) => `${option.label} (${option.count})`)).toEqual([
      "All (5)",
      "Worked less (2)",
      "Worked more (1)",
      "Too much non-work time (1)",
      "Worked less (last week) (1)",
    ]);
  });
});

describe("applyLineFilter", () => {
  it("keeps everything by default", () => {
    expect(applyLineFilter(LINES, { kind: "all", unreadOnly: false }, isRead)).toHaveLength(5);
  });

  it("keeps one kind of alert", () => {
    expect(
      applyLineFilter(LINES, { kind: "under_hours:daily", unreadOnly: false }, isRead).map((entry) => entry.flagId),
    ).toEqual(["less-1", "less-2"]);
  });

  it("keeps only the unread", () => {
    expect(
      applyLineFilter(LINES, { kind: "under_hours:daily", unreadOnly: true }, isRead).map((entry) => entry.flagId),
    ).toEqual(["less-1"]);
  });
});

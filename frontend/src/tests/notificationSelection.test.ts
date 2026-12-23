import { describe, expect, it } from "vitest";
import { selectLines, selectionState } from "@/lib/notificationSelection";
import type { NotificationLine } from "@/types/notifications";

const line = (flagId: string, viewedAt: string | null): NotificationLine => ({
  flagId,
  viewedAt,
  alert: "under_hours",
  period: "daily",
  periodStart: "2026-12-09",
  name: flagId,
  teamNames: [],
  workedSeconds: 0,
  expectedSeconds: 0,
  details: null,
  gapSeconds: 0,
  path: "/x",
  timesheetPath: "/t",
});

const LINES = [line("a", null), line("b", "2026-12-23T08:00:00Z"), line("c", null)];
const isRead = (entry: NotificationLine) => entry.viewedAt !== null;

describe("selectLines", () => {
  it("picks all, none, the read or the unread rows", () => {
    expect(selectLines(LINES, "all", isRead)).toEqual(["a", "b", "c"]);
    expect(selectLines(LINES, "none", isRead)).toEqual([]);
    expect(selectLines(LINES, "read", isRead)).toEqual(["b"]);
    expect(selectLines(LINES, "unread", isRead)).toEqual(["a", "c"]);
  });
});

describe("selectionState", () => {
  it("is empty, half or fully ticked", () => {
    expect(selectionState(0, 3)).toBe("none");
    expect(selectionState(2, 3)).toBe("some");
    expect(selectionState(3, 3)).toBe("all");
    expect(selectionState(0, 0)).toBe("none");
  });
});

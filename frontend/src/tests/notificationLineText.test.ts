import { describe, expect, it } from "vitest";
import {
  formatAlertDuration,
  isNoTimeTracked,
  isWeekly,
  lineButton,
  lineLabel,
  lineMessage,
  lineTeams,
  weekRange,
} from "@/lib/notificationLineText";
import type { NotificationLine } from "@/types/notifications";

const HOUR = 3600;

const line = (overrides: Partial<NotificationLine>): NotificationLine => ({
  flagId: "f1",
  viewedAt: null,
  alert: "under_hours",
  period: "daily",
  periodStart: "2026-12-09",
  name: "User 1",
  teamNames: ["Seed Team A"],
  workedSeconds: 5 * HOUR + 10 * 60,
  expectedSeconds: 8 * HOUR,
  details: null,
  gapSeconds: 2 * HOUR + 50 * 60,
  path: "/x",
  timesheetPath: "/t",
  ...overrides,
});

const nonWork = (top: { kind: "app" | "site"; name: string; seconds: number }[]) =>
  line({
    alert: "non_work",
    workedSeconds: null,
    expectedSeconds: null,
    gapSeconds: 100 * 60,
    details: { nonWorkSeconds: 100 * 60, trackedSeconds: 480 * 60, top },
  });

describe("formatAlertDuration", () => {
  it("writes hours and minutes like the tickets", () => {
    expect(formatAlertDuration(7 * HOUR + 5 * 60)).toBe("7h 05m");
    expect(formatAlertDuration(8 * HOUR)).toBe("8h");
    expect(formatAlertDuration(45 * 60)).toBe("45m");
  });
});

describe("weekRange", () => {
  it("names the month once, or both across a month end", () => {
    expect(weekRange("2026-12-14")).toBe("Dec 14–20");
    expect(weekRange("2026-11-30")).toBe("Nov 30 – Dec 6");
  });
});

describe("lineMessage", () => {
  it("worked less", () => {
    expect(lineMessage(line({}))).toBe("Tracked 5h 10m of the 8h expected — 2h 50m less.");
  });

  it("tracked nothing", () => {
    const none = line({ workedSeconds: 0, gapSeconds: 8 * HOUR });
    expect(isNoTimeTracked(none)).toBe(true);
    expect(lineMessage(none)).toBe("Didn't track any time. 8h was expected.");
  });

  it("worked less last week, naming the week once", () => {
    const weekly = line({
      period: "weekly",
      periodStart: "2026-11-30",
      workedSeconds: 40 * HOUR,
      expectedSeconds: 50 * HOUR,
      gapSeconds: 10 * HOUR,
    });
    expect(lineMessage(weekly)).toBe("Tracked 40h of the 50h expected last week (Nov 30 – Dec 6) — 10h less.");
    expect(lineLabel(weekly)).toBe("Less");
    expect(isWeekly(weekly)).toBe(true);
  });

  it("tracked nothing last week", () => {
    expect(
      lineMessage(line({ period: "weekly", periodStart: "2026-11-30", workedSeconds: 0, expectedSeconds: 40 * HOUR })),
    ).toBe("Didn't track any time last week (Nov 30 – Dec 6). 40h was expected.");
  });

  it("worked more", () => {
    const over = line({ alert: "over_hours", workedSeconds: 8 * HOUR, expectedSeconds: 4 * HOUR, gapSeconds: 4 * HOUR });
    expect(lineMessage(over)).toBe("Tracked 8h — 4h more than the 4h expected.");
    expect(lineLabel(over)).toBe("More");
  });

  it("too much non-work time, naming the top apps and sites", () => {
    const message = lineMessage(
      nonWork([
        { kind: "site", name: "youtube.com", seconds: 48 * 60 },
        { kind: "site", name: "facebook.com", seconds: 30 * 60 },
        { kind: "app", name: "Steam", seconds: 22 * 60 },
      ]),
    );
    expect(message).toBe(
      "Spent 1h 40m (21% of their tracked time) on non-work apps and sites, mostly youtube.com (48m), facebook.com (30m) and Steam (22m).",
    );
  });

  it("too much non-work time with one or no top app", () => {
    expect(lineMessage(nonWork([{ kind: "app", name: "Firefox", seconds: 100 * 60 }]))).toBe(
      "Spent 1h 40m (21% of their tracked time) on non-work apps and sites, mostly Firefox (1h 40m).",
    );
    expect(lineMessage(nonWork([]))).toBe("Spent 1h 40m (21% of their tracked time) on non-work apps and sites.");
  });
});

describe("lineLabel", () => {
  it("is short, so labels line up", () => {
    expect(lineLabel(line({}))).toBe("Less");
    expect(lineLabel(nonWork([]))).toBe("Non-work");
    expect(isWeekly(line({}))).toBe(false);
  });
});


describe("lineTeams", () => {
  it("lists their teams, or says they have none", () => {
    expect(lineTeams(line({ teamNames: ["Seed Team A", "Seed Team B"] }))).toBe("Seed Team A, Seed Team B");
    expect(lineTeams(line({ teamNames: [] }))).toBe("No team");
  });
});

describe("lineButton", () => {
  it("opens the Timesheet for hours alerts", () => {
    expect(lineButton(line({ path: "/time", timesheetPath: "/time" }))).toEqual({ label: "View timesheet", href: "/time" });
  });

  it("opens the Apps & URLs report for non-work time", () => {
    expect(lineButton({ ...nonWork([]), path: "/reports/apps-and-urls", timesheetPath: "/time" })).toEqual({
      label: "View report",
      href: "/reports/apps-and-urls",
    });
  });
});

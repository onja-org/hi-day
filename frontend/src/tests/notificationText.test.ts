import { describe, expect, it } from "vitest";
import {
  orderNotificationLines,
  notificationSubtitle,
  notificationTags,
  notificationTitle,
} from "@/lib/notificationText";
import type { NotificationLine } from "@/types/notifications";

const line = (overrides: Partial<NotificationLine>): NotificationLine => ({
  flagId: overrides.name ?? "f1",
  viewedAt: null,
  alert: "under_hours",
  period: "daily",
  name: "User 1",
  teamNames: [],
  periodStart: "2026-12-21",
  workedSeconds: 5 * 3600,
  expectedSeconds: 8 * 3600,
  details: null,
  gapSeconds: 3 * 3600,
  path: "/x",
  timesheetPath: "/t",
  ...overrides,
});

describe("notificationTitle", () => {
  it("names the day it reports on", () => {
    expect(notificationTitle({ dayKey: "2026-12-21" })).toBe("Smart alerts · Mon, Dec 21");
  });
});

describe("notificationSubtitle", () => {
  it("says how many people, without repeating the day", () => {
    expect(notificationSubtitle({ people: 1, weekStartKey: null })).toBe("1 person needs a look");
  });

  it("names last week when it is included", () => {
    expect(notificationSubtitle({ people: 6, weekStartKey: "2026-11-30" })).toBe(
      "6 people need a look · includes last week (Nov 30 – Dec 6)",
    );
  });
});

describe("notificationTags", () => {
  it("shows a tag per alert that caught anyone, in order", () => {
    expect(notificationTags({ under_hours: 3, over_hours: 0, non_work: 2 })).toEqual([
      { alert: "under_hours", text: "3 Worked less" },
      { alert: "non_work", text: "2 Too much non-work time" },
    ]);
  });
});

describe("orderNotificationLines", () => {
  it("mixes the alerts, taking turns, furthest off first in each", () => {
    const ordered = orderNotificationLines([
      line({ alert: "non_work", name: "Non-work 1", gapSeconds: 100 }),
      line({ alert: "non_work", name: "Non-work 2", gapSeconds: 50 }),
      line({ name: "Less small", gapSeconds: 60 }),
      line({ name: "Less big", gapSeconds: 6 * 3600 }),
      line({ alert: "over_hours", name: "More" }),
      line({ period: "weekly", name: "Less last week" }),
    ]);
    expect(ordered.map((entry) => entry.name)).toEqual([
      "Less big",
      "More",
      "Non-work 1",
      "Less last week",
      "Less small",
      "Non-work 2",
    ]);
  });
});

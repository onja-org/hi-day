import { describe, expect, it } from "vitest";
import { collectAppsUrlsItems } from "@/lib/collectAppsUrlsItems";
import type { AppsUrlsReportItem } from "@/types/appsUrlsReport";

const projects = [{ id: "p1", name: "Website" }];

const reportItems: AppsUrlsReportItem[] = [
  { dateKey: "2026-10-05", membershipId: "m1", memberName: "Ana", projectId: "p1", kind: "app", label: "Figma", seconds: 60 },
  { dateKey: "2026-10-05", membershipId: "m1", memberName: "Ana", projectId: null, kind: "app", label: "Slack", seconds: 30 },
  { dateKey: "2026-10-06", membershipId: "m2", memberName: "Ben", projectId: "p1", kind: "site", label: "github.com", seconds: 5 },
];

describe("collectAppsUrlsItems", () => {
  it("keeps each row, naming its project and keying it by member", () => {
    expect(collectAppsUrlsItems(reportItems, projects)).toEqual([
      { dateKey: "2026-10-05", projectId: "p1", projectName: "Website", label: "Figma", kind: "app", seconds: 60, memberId: "m1", memberName: "Ana" },
      { dateKey: "2026-10-05", projectId: null, projectName: "No project", label: "Slack", kind: "app", seconds: 30, memberId: "m1", memberName: "Ana" },
      { dateKey: "2026-10-06", projectId: "p1", projectName: "Website", label: "github.com", kind: "site", seconds: 5, memberId: "m2", memberName: "Ben" },
    ]);
  });

  it("returns nothing for an empty report", () => {
    expect(collectAppsUrlsItems([], projects)).toEqual([]);
  });
});

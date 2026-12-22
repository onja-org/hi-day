import { describe, expect, it } from "vitest";
import { appsUrlsLinkSettings } from "@/lib/appsUrlsLinkSettings";

describe("appsUrlsLinkSettings", () => {
  it("opens one person on one fixed day", () => {
    expect(appsUrlsLinkSettings({ membershipId: "m-1", date: "2026-12-21" })).toEqual({
      datePreset: null,
      days: { from: "2026-12-21", to: "2026-12-21" },
      scope: "all",
      grouping: "day",
      filters: { memberIds: ["m-1"], teamIds: [], projectIds: [] },
    });
  });

  it("opens your own report for a day without a person", () => {
    expect(appsUrlsLinkSettings({ membershipId: null, date: "2026-12-21" })).toMatchObject({
      scope: "me",
      filters: { memberIds: [] },
    });
  });

  it("ignores a link without a real day", () => {
    expect(appsUrlsLinkSettings({ membershipId: "m-1", date: null })).toBeUndefined();
    expect(appsUrlsLinkSettings({ membershipId: "m-1", date: "2026-02-31" })).toBeUndefined();
    expect(appsUrlsLinkSettings({ membershipId: "m-1", date: "yesterday" })).toBeUndefined();
  });
});

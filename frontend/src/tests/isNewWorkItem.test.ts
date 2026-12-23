import { describe, expect, it } from "vitest";
import { isNewWorkItem } from "@/lib/isNewWorkItem";

const NOW = new Date("2026-12-23T12:00:00Z");

describe("isNewWorkItem", () => {
  it("is new when first seen within the last 7 days", () => {
    expect(isNewWorkItem("2026-12-23T08:00:00Z", NOW)).toBe(true);
    expect(isNewWorkItem("2026-12-16T12:00:01Z", NOW)).toBe(true);
  });

  it("is not new once 7 days have passed", () => {
    expect(isNewWorkItem("2026-12-16T12:00:00Z", NOW)).toBe(false);
    expect(isNewWorkItem("2026-09-01T00:00:00Z", NOW)).toBe(false);
  });

  it("is not new without a first-seen date", () => {
    expect(isNewWorkItem(null, NOW)).toBe(false);
    expect(isNewWorkItem("not a date", NOW)).toBe(false);
  });
});

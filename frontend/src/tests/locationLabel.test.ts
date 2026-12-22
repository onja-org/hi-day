import { describe, expect, it } from "vitest";
import { locationLabel } from "@/lib/locationLabel";

describe("locationLabel", () => {
  const stamp = { latitude: -18.9, longitude: 47.5, accuracyMeters: 10 };

  it("names the job site the stamp fell in", () => {
    expect(locationLabel({ ...stamp, jobSiteName: "Office" })).toBe("Office");
  });

  it("falls back to the coordinates outside every site", () => {
    expect(locationLabel({ ...stamp, jobSiteName: null })).toBe(
      "-18.90000, 47.50000",
    );
  });
});

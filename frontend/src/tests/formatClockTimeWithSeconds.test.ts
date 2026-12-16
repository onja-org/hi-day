import { describe, expect, it } from "vitest";
import { formatClockTimeWithSeconds } from "@/lib/formatClockTimeWithSeconds";

describe("formatClockTimeWithSeconds", () => {
  it("keeps the seconds", () => {
    expect(formatClockTimeWithSeconds("2026-12-07T06:03:44.000Z", "UTC")).toMatch(
      /6:03:44/,
    );
  });

  // The timesheet's clock, not the viewer's: the same instant reads five
  // hours apart in Nairobi and Manila.
  it("reads the time on the given zone's clock", () => {
    const instant = "2026-12-07T06:03:44.000Z";

    expect(formatClockTimeWithSeconds(instant, "Africa/Nairobi")).toMatch(/9:03:44/);
    expect(formatClockTimeWithSeconds(instant, "Asia/Manila")).toMatch(/2:03:44/);
  });
});

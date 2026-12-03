import { describe, expect, it } from "vitest";
import { reportedLateLabel } from "@/lib/reportedLateLabel";

describe("reportedLateLabel", () => {
  it("says nothing for time that arrived in good time", () => {
    expect(reportedLateLabel({ reportedLateSeconds: null })).toBeNull();
    expect(reportedLateLabel({})).toBeNull();
    expect(reportedLateLabel({ reportedLateSeconds: 0 })).toBeNull();
  });

  it("gives hours and minutes", () => {
    expect(reportedLateLabel({ reportedLateSeconds: 40 * 60 })).toBe("Reported 40m late");
    expect(reportedLateLabel({ reportedLateSeconds: 3 * 3600 + 5 * 60 })).toBe(
      "Reported 3h 5m late",
    );
  });

  it("switches to days past two", () => {
    expect(reportedLateLabel({ reportedLateSeconds: 47 * 3600 })).toBe("Reported 47h late");
    expect(reportedLateLabel({ reportedLateSeconds: 5 * 86400 + 3600 })).toBe(
      "Reported 5 days late",
    );
  });
});

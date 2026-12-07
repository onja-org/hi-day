import { describe, expect, it } from "vitest";
import { recordedOffline } from "@/lib/recordedOffline";

describe("recordedOffline", () => {
  it("says nothing for time that arrived in good time", () => {
    expect(recordedOffline({ reportedLateSeconds: null })).toBeNull();
    expect(recordedOffline({})).toBeNull();
    expect(recordedOffline({ reportedLateSeconds: 0 })).toBeNull();
  });

  it("tags late time and says how late in hours and minutes", () => {
    expect(recordedOffline({ reportedLateSeconds: 40 * 60 })).toMatchObject({
      label: "Recorded offline",
      lateBy: "40m",
    });
    expect(recordedOffline({ reportedLateSeconds: 3 * 3600 + 5 * 60 })?.lateBy).toBe("3h 5m");
  });

  it("explains a desktop's late time as offline tracking", () => {
    expect(
      recordedOffline({ reportedLateSeconds: 40 * 60, source: "agent" })?.explanation,
    ).toContain("the desktop app was offline");
  });

  it("explains a web timer's late time as a kept gap after lost contact", () => {
    const explanation = recordedOffline({
      reportedLateSeconds: 104 * 60,
      source: "web",
    })?.explanation;
    expect(explanation).toContain("lost contact with this web timer for 1h 44m");
    expect(explanation).toContain("said they were working");
  });

  it("switches to days past two", () => {
    expect(recordedOffline({ reportedLateSeconds: 47 * 3600 })?.lateBy).toBe("47h");
    expect(recordedOffline({ reportedLateSeconds: 5 * 86400 + 3600 })?.lateBy).toBe("5 days");
  });
});

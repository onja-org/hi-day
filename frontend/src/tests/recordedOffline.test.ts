import { describe, expect, it } from "vitest";
import { recordedOffline } from "@/lib/recordedOffline";

describe("recordedOffline", () => {
  it("says nothing for time that arrived in good time", () => {
    expect(recordedOffline({ reportedLateSeconds: null })).toBeNull();
    expect(recordedOffline({})).toBeNull();
    expect(recordedOffline({ reportedLateSeconds: 0 })).toBeNull();
  });

  it("tags late time and says how late in hours and minutes", () => {
    expect(recordedOffline({ reportedLateSeconds: 40 * 60 })).toEqual({
      label: "Recorded offline",
      lateBy: "40m",
    });
    expect(recordedOffline({ reportedLateSeconds: 3 * 3600 + 5 * 60 })?.lateBy).toBe("3h 5m");
  });

  it("switches to days past two", () => {
    expect(recordedOffline({ reportedLateSeconds: 47 * 3600 })?.lateBy).toBe("47h");
    expect(recordedOffline({ reportedLateSeconds: 5 * 86400 + 3600 })?.lateBy).toBe("5 days");
  });
});

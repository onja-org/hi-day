import { describe, expect, it } from "vitest";
import { changedDatetimeValue } from "@/lib/changedDatetimeValue";

// A recorded time with seconds, as a fresh timer's start always has.
const RECORDED = "2026-11-11T07:53:20.637Z";
// What the form hands back for that same minute: a whole-minute instant.
const SAME_MINUTE = "2026-11-11T07:53:00.000Z";

describe("changedDatetimeValue", () => {
  it("treats the recorded minute as unchanged, so its seconds survive", () => {
    expect(changedDatetimeValue(SAME_MINUTE, RECORDED)).toBeUndefined();
  });

  it("returns a different minute", () => {
    const earlier = "2026-11-11T07:50:00.000Z";

    expect(changedDatetimeValue(earlier, RECORDED)).toBe(earlier);
  });

  // Five hours is the ticket's gap between two clocks: the same digits
  // typed in another zone are a different time, not the same one.
  it("returns the same wall-clock minute in another zone as a change", () => {
    const fiveHoursOff = "2026-11-11T02:53:00.000Z";

    expect(changedDatetimeValue(fiveHoursOff, RECORDED)).toBe(fiveHoursOff);
  });

  it("returns any value when there was none recorded", () => {
    expect(changedDatetimeValue(SAME_MINUTE, null)).toBe(SAME_MINUTE);
  });

  it("returns nothing for an empty field", () => {
    expect(changedDatetimeValue("", RECORDED)).toBeUndefined();
  });
});

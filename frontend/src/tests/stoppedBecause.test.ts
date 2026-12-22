import { describe, expect, it } from "vitest";
import { stoppedBecause } from "@/lib/stoppedBecause";

// "Why did my timer stop?" used to mean asking the person. The timesheet
// now says why Hi Day ended an entry, or nothing when the person did.
describe("stoppedBecause", () => {
  it("says nothing for an entry the person stopped", () => {
    expect(stoppedBecause({ stopReason: null })).toBeNull();
    expect(stoppedBecause({})).toBeNull();
  });

  it.each([
    ["idle", "No mouse or keyboard activity"],
    ["sleep", "The computer went to sleep"],
    ["shutdown", "The computer shut down or restarted"],
    ["app_quit", "Hi Day was closed"],
    ["app_update", "Hi Day restarted to install an update"],
    ["app_closed_unexpectedly", "Hi Day closed unexpectedly"],
    ["daily_limit", "Daily work-time limit reached"],
    ["weekly_limit", "Weekly work-time limit reached"],
    ["app_not_allowed", "Tracking from this app no longer allowed"],
    ["no_contact", "No contact from the device for 30 minutes"],
    ["page_no_contact", "The web page stopped checking in for 30 minutes"],
  ] as const)("names why Hi Day ended it: %s", (stopReason, reason) => {
    expect(stoppedBecause({ stopReason })).toEqual({
      label: "Stopped by Hi Day",
      reason,
    });
  });

  it("still tags a reason it does not know, rather than hiding the stop", () => {
    expect(stoppedBecause({ stopReason: "something_newer" })).toEqual({
      label: "Stopped by Hi Day",
      reason: null,
    });
  });
});

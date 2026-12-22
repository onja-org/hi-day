import { describe, expect, it } from "vitest";
import { smartAlertsProblem } from "@/lib/smartAlertsProblem";
import type { SmartAlertSettings } from "@/types/smartAlerts";

const DEFAULTS: SmartAlertSettings = {
  underHours: { enabled: false, periods: "daily", toleranceMinutes: 60, teamIds: null },
  overHours: { enabled: false, periods: "daily", toleranceMinutes: 60, teamIds: null },
  nonWork: { enabled: false, mode: "minutes", minutes: 60, percent: 20, teamIds: null },
  excludedMembershipIds: [],
};

describe("smartAlertsProblem", () => {
  it("accepts the defaults", () => {
    expect(smartAlertsProblem(DEFAULTS)).toBeNull();
  });

  it("asks for a limit when the hours field is emptied", () => {
    expect(
      smartAlertsProblem({ ...DEFAULTS, underHours: { ...DEFAULTS.underHours, toleranceMinutes: 0 } }),
    ).toBe("Worked less than expected: set how far off is OK.");
  });

  it("refuses a limit longer than a week", () => {
    expect(
      smartAlertsProblem({ ...DEFAULTS, overHours: { ...DEFAULTS.overHours, toleranceMinutes: 7 * 24 * 60 + 1 } }),
    ).toBe("Worked more than expected: the limit can't be more than a week.");
  });

  it("only checks the non-work limit that is in use", () => {
    expect(
      smartAlertsProblem({ ...DEFAULTS, nonWork: { ...DEFAULTS.nonWork, mode: "minutes", percent: 0 } }),
    ).toBeNull();
    expect(
      smartAlertsProblem({ ...DEFAULTS, nonWork: { ...DEFAULTS.nonWork, mode: "percent", percent: 101 } }),
    ).toBe("Too much non-work time: the share must be between 1% and 100%.");
    expect(
      smartAlertsProblem({ ...DEFAULTS, nonWork: { ...DEFAULTS.nonWork, minutes: 0 } }),
    ).toBe("Too much non-work time: minutes must be between 1 and 1440.");
  });

  it("asks for a team when an alert is limited to teams but none are picked", () => {
    expect(
      smartAlertsProblem({ ...DEFAULTS, nonWork: { ...DEFAULTS.nonWork, teamIds: [] } }),
    ).toBe("Too much non-work time: pick at least one team, or choose everyone.");
  });
});

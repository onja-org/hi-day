import { describe, expect, it } from "vitest";
import {
  workTimeDefaultsInput,
  workTimeDefaultsOf,
  workTimeDefaultsProblem,
} from "@/lib/workTimeDefaults";
import type { OrganisationProfile, WorkTimeDefaults } from "@/types/organisation";

const LIMITS = {
  expectedWorkDays: [1, 2, 3, 4, 5],
  trackingDisabledDays: [],
  expectedWeeklyHours: 40,
  weeklyLimitHours: null,
  dailyLimitHours: null,
};

describe("workTimeDefaultsOf", () => {
  it("adds the organisation's working hours per day as Expected daily hours", () => {
    const organisation = { workTimeLimits: LIMITS, workingHoursPerDay: 7 } as unknown as OrganisationProfile;
    expect(workTimeDefaultsOf(organisation)).toEqual({ ...LIMITS, expectedDailyHours: 7 });
  });
});

describe("workTimeDefaultsInput", () => {
  it("saves Expected daily hours as workingHoursPerDay", () => {
    expect(workTimeDefaultsInput({ ...LIMITS, expectedDailyHours: 6 })).toEqual({
      ...LIMITS,
      workingHoursPerDay: 6,
    });
  });

  it("leaves working hours alone while the field is empty", () => {
    expect(workTimeDefaultsInput({ ...LIMITS, expectedDailyHours: null })).toEqual(LIMITS);
  });
});

describe("workTimeDefaultsProblem", () => {
  const withHours = (expectedDailyHours: number | null): WorkTimeDefaults => ({
    ...LIMITS,
    expectedDailyHours,
  });

  it("accepts 1 to 24 hours", () => {
    expect(workTimeDefaultsProblem(withHours(8))).toBeNull();
    expect(workTimeDefaultsProblem(withHours(24))).toBeNull();
  });

  it("rejects an empty, zero or too-large value", () => {
    expect(workTimeDefaultsProblem(withHours(null))).not.toBeNull();
    expect(workTimeDefaultsProblem(withHours(0))).not.toBeNull();
    expect(workTimeDefaultsProblem(withHours(25))).not.toBeNull();
  });
});

import type {
  OrganisationProfile,
  UpdateOrganisationInput,
  WorkTimeDefaults,
} from "@/types/organisation";

/** Work time limits' "Default settings": the organisation's limits plus
 * its Expected daily hours, which the API keeps as `workingHoursPerDay`. */
export function workTimeDefaultsOf(organisation: OrganisationProfile): WorkTimeDefaults {
  return {
    ...organisation.workTimeLimits,
    expectedDailyHours: organisation.workingHoursPerDay,
  };
}

/** The update that saves those defaults. */
export function workTimeDefaultsInput({
  expectedDailyHours,
  ...limits
}: WorkTimeDefaults): UpdateOrganisationInput {
  return {
    ...limits,
    ...(expectedDailyHours === null ? {} : { workingHoursPerDay: expectedDailyHours }),
  };
}

/** Why the defaults can't be saved yet, or `null`. */
export function workTimeDefaultsProblem(defaults: WorkTimeDefaults): string | null {
  const hours = defaults.expectedDailyHours;
  if (hours === null || hours < 1 || hours > 24) {
    return "Expected daily hours must be between 1 and 24.";
  }
  return null;
}

export interface WorkingHoursPolicy {
  hoursPerDay: number;
}

/** Applied whenever an Organisation hasn't explicitly set this (including
 * every org created before this existed) — informational only, never
 * enforced as a cap: a member can track more or less than this in a day. */
export const DEFAULT_WORKING_HOURS_PER_DAY = 8;

export const DEFAULT_WORKING_HOURS_POLICY: WorkingHoursPolicy = {
  hoursPerDay: DEFAULT_WORKING_HOURS_PER_DAY,
};

/**
 * A member's Expected daily hours: their own when set, the Organisation's
 * otherwise. `own` is the raw `numeric` column, which pg hands back as a
 * string.
 */
export function resolveExpectedDailyHours(
  own: string | null | undefined,
  organisationHoursPerDay: number,
): number {
  return own === null || own === undefined
    ? organisationHoursPerDay
    : Number(own);
}

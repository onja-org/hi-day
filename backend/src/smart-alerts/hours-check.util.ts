import { weekdayOfKey } from '../common/zoned-time.util';
import { resolveExpectedDailyHours } from '../organisations/working-hours-policy';
import type {
  AlertPeriods,
  HoursAlertSettings,
  SmartAlertSettings,
} from './smart-alerts.util';

/**
 * The hours check: once a day or week is over, who worked further from
 * what they were expected to than the admin's limit allows. Pure, so the
 * rules can be tested without a database; `HoursCheckService` feeds it.
 */

export type SmartAlertKind = 'under_hours' | 'over_hours' | 'non_work';
export type HoursAlertKind = Exclude<SmartAlertKind, 'non_work'>;
export type CheckPeriod = 'daily' | 'weekly';

/** What a person is expected to work, before any period is applied. */
export interface ExpectedHours {
  /** 0 = Sunday, matching `weekdayOfKey`. */
  expectedWorkDays: number[];
  expectedDailyHours: number;
  /** `null`: no weekly target, so the weekly check skips them. */
  expectedWeeklyHours: number | null;
}

/** A Membership's own Work time limits, falling back to the Organisation's. */
export function expectedHoursOf(
  membership: {
    expectedWorkDays: number[] | null;
    expectedDailyHours: string | null;
    expectedWeeklyHours: string | null;
  },
  organisation: {
    expectedWorkDays: number[];
    hoursPerDay: number;
    expectedWeeklyHours: number | null;
  },
): ExpectedHours {
  return {
    expectedWorkDays:
      membership.expectedWorkDays ?? organisation.expectedWorkDays,
    expectedDailyHours: resolveExpectedDailyHours(
      membership.expectedDailyHours,
      organisation.hoursPerDay,
    ),
    expectedWeeklyHours:
      membership.expectedWeeklyHours === null
        ? organisation.expectedWeeklyHours
        : Number(membership.expectedWeeklyHours),
  };
}

/**
 * Seconds expected over the period starting `periodStart`, or `null` when
 * the period isn't checked for them: a day they aren't expected to work,
 * or a week with no weekly target.
 */
export function expectedSecondsFor(
  period: CheckPeriod,
  periodStart: string,
  expected: ExpectedHours,
): number | null {
  if (period === 'weekly') {
    return expected.expectedWeeklyHours === null
      ? null
      : Math.round(expected.expectedWeeklyHours * 3600);
  }
  if (!expected.expectedWorkDays.includes(weekdayOfKey(periodStart))) {
    return null;
  }
  return Math.round(expected.expectedDailyHours * 3600);
}

export function coversPeriod(
  periods: AlertPeriods,
  period: CheckPeriod,
): boolean {
  return periods === 'both' || periods === period;
}

/** `null` teams is everyone. */
export function inScope(
  teamIds: string[] | null,
  memberTeamIds: readonly string[],
): boolean {
  return teamIds === null || memberTeamIds.some((id) => teamIds.includes(id));
}

/** The hours alerts switched on for this period. */
export function activeHoursAlerts(
  settings: SmartAlertSettings,
  period: CheckPeriod,
): { alert: HoursAlertKind; settings: HoursAlertSettings }[] {
  return [
    { alert: 'under_hours' as const, settings: settings.underHours },
    { alert: 'over_hours' as const, settings: settings.overHours },
  ].filter(
    (entry) =>
      entry.settings.enabled && coversPeriod(entry.settings.periods, period),
  );
}

/** Whether any switched-on hours alert could flag this person. */
export function isWatched(
  settings: SmartAlertSettings,
  period: CheckPeriod,
  member: { membershipId: string; teamIds: readonly string[] },
): boolean {
  if (settings.excludedMembershipIds.includes(member.membershipId)) {
    return false;
  }
  return activeHoursAlerts(settings, period).some((entry) =>
    inScope(entry.settings.teamIds, member.teamIds),
  );
}

export interface HoursCheckMember {
  membershipId: string;
  teamIds: string[];
  expectedSeconds: number;
  workedSeconds: number;
}

export interface HoursFlag {
  membershipId: string;
  alert: HoursAlertKind;
  expectedSeconds: number;
  workedSeconds: number;
}

/**
 * Who to flag: further short of (or over) expected than the alert's limit.
 * Exactly at the limit is still fine. Someone left out is never flagged.
 */
export function hoursFlags(
  settings: SmartAlertSettings,
  period: CheckPeriod,
  members: readonly HoursCheckMember[],
): HoursFlag[] {
  const alerts = activeHoursAlerts(settings, period);
  const flags: HoursFlag[] = [];
  for (const member of members) {
    if (settings.excludedMembershipIds.includes(member.membershipId)) continue;
    for (const entry of alerts) {
      if (!inScope(entry.settings.teamIds, member.teamIds)) continue;
      const off =
        entry.alert === 'under_hours'
          ? member.expectedSeconds - member.workedSeconds
          : member.workedSeconds - member.expectedSeconds;
      if (off > entry.settings.toleranceMinutes * 60) {
        flags.push({
          membershipId: member.membershipId,
          alert: entry.alert,
          expectedSeconds: member.expectedSeconds,
          workedSeconds: member.workedSeconds,
        });
      }
    }
  }
  return flags;
}

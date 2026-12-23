import type { SmartAlertKind } from './hours-check.util';
import { nonWorkReportPath } from './non-work-check.util';

/**
 * Where a flag's "see their activity" goes, relative to the app: their
 * Timesheet for the day (or the week's first day) for hours alerts, the
 * Apps & URLs report for that day for non-work time.
 */
export function flagActivityPath(
  organisationPublicId: number,
  flag: { alert: SmartAlertKind; membershipId: string; periodStart: string },
): string {
  if (flag.alert === 'non_work') {
    return nonWorkReportPath(
      organisationPublicId,
      flag.membershipId,
      flag.periodStart,
    );
  }
  return timesheetPath(
    organisationPublicId,
    flag.membershipId,
    flag.periodStart,
  );
}

/** Their Timesheet, opened on that day (or a week's first day). */
export function timesheetPath(
  organisationPublicId: number,
  membershipId: string,
  dateKey: string,
): string {
  const query = new URLSearchParams({ member: membershipId, date: dateKey });
  return `/organisations/${organisationPublicId}/time_entries?${query.toString()}`;
}

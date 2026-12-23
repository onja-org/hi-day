import type { NonCoreItem } from '../work-classification/work-classification.util';
import { inScope } from './hours-check.util';
import type {
  NonWorkAlertSettings,
  SmartAlertSettings,
} from './smart-alerts.util';

/**
 * The non-work check: once a day is over, who spent more of it on apps and
 * websites labelled non-core than the admin's limit allows. Pure, so the
 * rules can be tested without a database; `NonWorkCheckService` feeds it.
 */

/** How many non-work apps and websites a flag lists. */
export const TOP_NON_WORK_ITEMS = 3;

/** What a non-work flag records, for the morning email. */
export interface NonWorkFlagDetails {
  nonWorkSeconds: number;
  /** All app and site time on the timer that day — work, non-work and
   * unlabelled — the share is taken of. */
  trackedSeconds: number;
  /** The non-work apps and websites that took the most time. */
  top: NonCoreItem[];
}

/** Whether the non-work alert could flag this person today. */
export function isWatchedForNonWork(
  settings: SmartAlertSettings,
  member: { membershipId: string; teamIds: readonly string[] },
): boolean {
  return (
    settings.nonWork.enabled &&
    !settings.excludedMembershipIds.includes(member.membershipId) &&
    inScope(settings.nonWork.teamIds, member.teamIds)
  );
}

/**
 * Over the limit: more non-work minutes than allowed, or a bigger share of
 * the day's app and site time — whichever the admin chose. Exactly at the
 * limit is still fine.
 */
export function isOverNonWorkLimit(
  limit: NonWorkAlertSettings,
  day: { nonWorkSeconds: number; trackedSeconds: number },
): boolean {
  if (day.nonWorkSeconds === 0) return false;
  if (limit.mode === 'minutes') {
    return day.nonWorkSeconds > limit.minutes * 60;
  }
  return day.nonWorkSeconds * 100 > limit.percent * day.trackedSeconds;
}

export function nonWorkDetails(
  split: {
    coreSeconds: number;
    nonCoreSeconds: number;
    unclassifiedSeconds: number;
  },
  nonCoreItems: readonly NonCoreItem[],
): NonWorkFlagDetails {
  return {
    nonWorkSeconds: split.nonCoreSeconds,
    trackedSeconds:
      split.coreSeconds + split.nonCoreSeconds + split.unclassifiedSeconds,
    top: nonCoreItems.slice(0, TOP_NON_WORK_ITEMS),
  };
}

/**
 * Where a non-work flag links: the Apps & URLs report, filtered to that
 * person on that day. A fixed `date`, so the link still opens the right
 * day when followed later.
 */
export function nonWorkReportPath(
  organisationPublicId: number,
  membershipId: string,
  dayKey: string,
): string {
  const query = new URLSearchParams({ membershipId, date: dayKey });
  return `/organisations/${organisationPublicId}/reports/apps-and-urls?${query.toString()}`;
}

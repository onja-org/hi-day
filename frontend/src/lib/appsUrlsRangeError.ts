import { APPS_URLS_MAX_DAYS } from "@/lib/appsUrlsReportConfig";

/** Why the Apps & URLs report can't show a range of `dayCount` days, or null when it can — whatever the team's size. */
export function appsUrlsRangeError(dayCount: number): string | null {
  return dayCount > APPS_URLS_MAX_DAYS ? `Choose a date range of ${APPS_URLS_MAX_DAYS} days or fewer.` : null;
}

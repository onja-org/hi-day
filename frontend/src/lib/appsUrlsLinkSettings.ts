import { EMPTY_REPORT_FILTERS } from "./reportFilters";
import { addDaysToKey } from "./timezone";
import type { SavedReportSettings } from "@/types/savedReport";

/**
 * The Apps & URLs report's starting settings from a link such as
 * `?membershipId=…&date=2026-12-21` — one person on one fixed day, what a
 * smart alert email links to. `undefined` when the link doesn't name a
 * valid day, so the report opens as usual.
 */
export function appsUrlsLinkSettings(query: {
  membershipId: string | null;
  date: string | null;
}): SavedReportSettings | undefined {
  if (query.date === null || !isDateKey(query.date)) return undefined;
  return {
    datePreset: null,
    days: { from: query.date, to: query.date },
    scope: query.membershipId ? "all" : "me",
    grouping: "day",
    filters: {
      ...EMPTY_REPORT_FILTERS,
      memberIds: query.membershipId ? [query.membershipId] : [],
    },
  };
}

/** A real calendar date, so `2026-02-31` is refused rather than rolled over. */
function isDateKey(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && addDaysToKey(value, 0) === value;
}

import type { ReportScope } from "./reportScope";

/** One app or website's time in one project on one day — what the Apps & URLs report is built from. */
export type AppsUrlsItem = {
  /** The day, "2026-10-05". */
  dateKey: string;
  projectId: string | null;
  projectName: string;
  /** App name, or the site's host. */
  label: string;
  kind: "app" | "site";
  seconds: number;
  /** Whose activity it is: their membership id. */
  memberId: string;
  memberName: string;
};

/** One row of the backend's Apps & URLs report: an app's or site's time for one member, project and day. */
export type AppsUrlsReportItem = {
  dateKey: string;
  membershipId: string;
  memberName: string;
  projectId: string | null;
  kind: "app" | "site";
  /** App name, the site's host, or "Unknown website (…)". */
  label: string;
  seconds: number;
};

/** What the report loads in one request: a range of days and, on "all", which members or teams. */
export type AppsUrlsReportQuery = {
  /** First day, "2026-12-01". */
  from: string;
  /** Last day, inclusive. */
  to: string;
  scope: ReportScope;
  memberIds: string[];
  teamIds: string[];
};

export type GetAppsUrlsReportResult = { ok: true; items: AppsUrlsReportItem[] } | { ok: false; message: string };

export type AppsUrlsGrouping = "date" | "project" | "member";

/** Every column the report can show besides time: the groupings, plus the app or site, which is always a detail. */
export type AppsUrlsDimension = AppsUrlsGrouping | "app";

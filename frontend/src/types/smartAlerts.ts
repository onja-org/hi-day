import type { ApiResult } from "./api";

/** Mirrors the backend's `smart-alerts.util.ts`. */
export type AlertPeriods = "daily" | "weekly" | "both";

export type NonWorkMode = "minutes" | "percent";

export type HoursAlertSettings = {
  enabled: boolean;
  periods: AlertPeriods;
  /** How far off expected is still fine. */
  toleranceMinutes: number;
  /** `null` is everyone; otherwise only members of these teams. */
  teamIds: string[] | null;
};

export type NonWorkAlertSettings = {
  enabled: boolean;
  mode: NonWorkMode;
  minutes: number;
  /** Share of the day's tracked time, 1–100. */
  percent: number;
  teamIds: string[] | null;
};

export type SmartAlertSettings = {
  underHours: HoursAlertSettings;
  overHours: HoursAlertSettings;
  nonWork: NonWorkAlertSettings;
  /** Never flagged, even when their team is included. */
  excludedMembershipIds: string[];
};

export type SmartAlertsView = {
  settings: SmartAlertSettings;
  /** Without it, weekly hours alerts can't flag anyone. */
  hasExpectedWeeklyHours: boolean;
};

export type SmartAlertsResult = ApiResult<{ view: SmartAlertsView }>;

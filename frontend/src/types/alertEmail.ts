import type { ApiResult } from "./api";

/** Your own morning smart alert email in one organisation. */
export type AlertEmailPreference = {
  /** Only admins and team managers are sent it. */
  available: boolean;
  /** Whether it reaches you: available, and not stopped. */
  enabled: boolean;
};

export type AlertEmailPreferenceResult = ApiResult<{
  preference: AlertEmailPreference;
}>;

export type UnsubscribeAlertEmailResult = ApiResult<{
  organisationName: string;
}>;

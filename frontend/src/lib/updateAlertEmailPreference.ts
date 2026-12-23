import { API_URL } from "./apiUrl";
import { GENERIC_ERROR_MESSAGE, parseApiErrorMessage } from "./parseApiError";
import type { AlertEmailPreference, AlertEmailPreferenceResult } from "@/types/alertEmail";

/** Switches your own morning smart alert email on or off. */
export async function updateAlertEmailPreference(
  organisationId: string,
  enabled: boolean,
): Promise<AlertEmailPreferenceResult> {
  let response: Response;
  try {
    response = await fetch(`${API_URL}/organisations/${organisationId}/smart-alerts/email/me`, {
      method: "PATCH",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled }),
    });
  } catch {
    return { ok: false, message: GENERIC_ERROR_MESSAGE };
  }

  if (response.ok) {
    const preference: AlertEmailPreference = await response.json();
    return {
      ok: true,
      message: enabled ? "Alert email turned on" : "Alert email turned off",
      preference,
    };
  }

  return { ok: false, message: await parseApiErrorMessage(response) };
}

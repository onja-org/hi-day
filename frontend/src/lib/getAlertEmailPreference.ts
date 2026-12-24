import { API_URL } from "./apiUrl";
import { GENERIC_ERROR_MESSAGE, parseApiErrorMessage } from "./parseApiError";
import type { AlertEmailPreference, AlertEmailPreferenceResult } from "@/types/alertEmail";

/** Your own morning smart alert email in this organisation. */
export async function getAlertEmailPreference(
  organisationId: string,
): Promise<AlertEmailPreferenceResult> {
  let response: Response;
  try {
    response = await fetch(`${API_URL}/organisations/${organisationId}/smart-alerts/email/me`, {
      credentials: "include",
    });
  } catch {
    return { ok: false, message: GENERIC_ERROR_MESSAGE };
  }

  if (response.ok) {
    const preference: AlertEmailPreference = await response.json();
    return { ok: true, message: "", preference };
  }

  return { ok: false, message: await parseApiErrorMessage(response) };
}

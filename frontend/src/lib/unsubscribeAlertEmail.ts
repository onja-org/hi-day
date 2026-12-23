import { API_URL } from "./apiUrl";
import { GENERIC_ERROR_MESSAGE, parseApiErrorMessage } from "./parseApiError";
import type { UnsubscribeAlertEmailResult } from "@/types/alertEmail";

/** The alert email's "Stop these alerts" link — works without signing in. */
export async function unsubscribeAlertEmail(token: string): Promise<UnsubscribeAlertEmailResult> {
  let response: Response;
  try {
    response = await fetch(`${API_URL}/smart-alerts/unsubscribe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    });
  } catch {
    return { ok: false, message: GENERIC_ERROR_MESSAGE };
  }

  if (response.ok) {
    const body: { organisationName: string } = await response.json();
    return { ok: true, message: "Alert email turned off", organisationName: body.organisationName };
  }

  return { ok: false, message: await parseApiErrorMessage(response) };
}

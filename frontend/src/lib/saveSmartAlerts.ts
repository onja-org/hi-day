import { API_URL } from "./apiUrl";
import type { SmartAlertSettings, SmartAlertsResult } from "@/types/smartAlerts";

const GENERIC_ERROR_MESSAGE = "Something went wrong. Please try again.";

/** Replaces the smart alert settings. Alert changes apply from the next day or week; people left out, straight away. */
export async function saveSmartAlerts(
  organisationId: string,
  settings: SmartAlertSettings,
): Promise<SmartAlertsResult> {
  let response: Response;
  try {
    response = await fetch(`${API_URL}/organisations/${organisationId}/smart-alerts`, {
      method: "PUT",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(settings),
    });
  } catch {
    return { ok: false, message: GENERIC_ERROR_MESSAGE };
  }

  if (response.ok) {
    return { ok: true, message: "", view: await response.json() };
  }
  const data = (await response.json().catch(() => null)) as { message?: string[] | string } | null;
  const message = Array.isArray(data?.message) ? data.message[0] : data?.message;
  return { ok: false, message: message ?? GENERIC_ERROR_MESSAGE };
}

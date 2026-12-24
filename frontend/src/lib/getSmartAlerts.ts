import { API_URL } from "./apiUrl";
import type { SmartAlertsResult } from "@/types/smartAlerts";

const GENERIC_ERROR_MESSAGE = "Something went wrong. Please try again.";

/** The organisation's latest smart alert settings. Admin-only. */
export async function getSmartAlerts(organisationId: string): Promise<SmartAlertsResult> {
  let response: Response;
  try {
    response = await fetch(`${API_URL}/organisations/${organisationId}/smart-alerts`, {
      method: "GET",
      credentials: "include",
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

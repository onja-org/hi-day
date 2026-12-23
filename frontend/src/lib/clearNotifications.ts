import { API_URL } from "./apiUrl";
import { GENERIC_ERROR_MESSAGE, parseApiErrorMessage } from "./parseApiError";
import type { MarkNotificationReadResult } from "@/types/notifications";

/** Clears your notification bell in this organisation. */
export async function clearNotifications(organisationId: string): Promise<MarkNotificationReadResult> {
  let response: Response;
  try {
    response = await fetch(`${API_URL}/organisations/${organisationId}/notifications`, {
      method: "DELETE",
      credentials: "include",
    });
  } catch {
    return { ok: false, message: GENERIC_ERROR_MESSAGE };
  }

  if (response.ok) return { ok: true, message: "Notifications cleared" };
  return { ok: false, message: await parseApiErrorMessage(response) };
}

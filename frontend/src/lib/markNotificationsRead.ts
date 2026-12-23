import { API_URL } from "./apiUrl";
import { GENERIC_ERROR_MESSAGE, parseApiErrorMessage } from "./parseApiError";
import type { MarkNotificationReadResult } from "@/types/notifications";

/** Marks one notification read, or all of yours when no id is given. */
export async function markNotificationsRead(
  organisationId: string,
  notificationId?: string,
): Promise<MarkNotificationReadResult> {
  const path = notificationId
    ? `notifications/${encodeURIComponent(notificationId)}/read`
    : "notifications/read";
  let response: Response;
  try {
    response = await fetch(`${API_URL}/organisations/${organisationId}/${path}`, {
      method: "POST",
      credentials: "include",
    });
  } catch {
    return { ok: false, message: GENERIC_ERROR_MESSAGE };
  }

  if (response.ok) return { ok: true, message: "" };
  return { ok: false, message: await parseApiErrorMessage(response) };
}

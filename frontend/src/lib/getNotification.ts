import { API_URL } from "./apiUrl";
import { GENERIC_ERROR_MESSAGE, parseApiErrorMessage } from "./parseApiError";
import type { NotificationDetail, NotificationDetailResult } from "@/types/notifications";

/** One of your notifications, with everyone it lists. */
export async function getNotification(
  organisationId: string,
  notificationId: string,
): Promise<NotificationDetailResult> {
  let response: Response;
  try {
    response = await fetch(
      `${API_URL}/organisations/${organisationId}/notifications/${encodeURIComponent(notificationId)}`,
      { credentials: "include" },
    );
  } catch {
    return { ok: false, message: GENERIC_ERROR_MESSAGE };
  }

  if (response.ok) {
    const notification: NotificationDetail = await response.json();
    return { ok: true, message: "", notification };
  }
  return { ok: false, message: await parseApiErrorMessage(response) };
}

import { API_URL } from "./apiUrl";
import { GENERIC_ERROR_MESSAGE, parseApiErrorMessage } from "./parseApiError";
import type { NotificationList, NotificationListResult } from "@/types/notifications";

/** Your latest notifications in this organisation, newest first, and how many are unread. */
export async function getNotifications(organisationId: string, limit: number): Promise<NotificationListResult> {
  let response: Response;
  try {
    response = await fetch(`${API_URL}/organisations/${organisationId}/notifications?limit=${limit}`, {
      credentials: "include",
    });
  } catch {
    return { ok: false, message: GENERIC_ERROR_MESSAGE };
  }

  if (response.ok) {
    const list: NotificationList = await response.json();
    return { ok: true, message: "", list };
  }
  return { ok: false, message: await parseApiErrorMessage(response) };
}

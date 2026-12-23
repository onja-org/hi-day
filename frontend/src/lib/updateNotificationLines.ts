import { API_URL } from "./apiUrl";
import { GENERIC_ERROR_MESSAGE, parseApiErrorMessage } from "./parseApiError";
import type { MarkNotificationReadResult } from "@/types/notifications";

/**
 * Marks some people in a notification read or unread, or deletes them from
 * it — for you only.
 */
export async function updateNotificationLines(
  organisationId: string,
  notificationId: string,
  change: { flagIds: string[]; action: "read" | "unread" | "remove" },
): Promise<MarkNotificationReadResult> {
  const path = change.action === "remove" ? "remove" : "read";
  const body = change.action === "remove" ? { flagIds: change.flagIds } : { flagIds: change.flagIds, read: change.action === "read" };
  let response: Response;
  try {
    response = await fetch(
      `${API_URL}/organisations/${organisationId}/notifications/${encodeURIComponent(notificationId)}/flags/${path}`,
      {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        // Opening a row also navigates away, and marking it read must still land.
        keepalive: true,
      },
    );
  } catch {
    return { ok: false, message: GENERIC_ERROR_MESSAGE };
  }

  if (response.ok) return { ok: true, message: "" };
  return { ok: false, message: await parseApiErrorMessage(response) };
}

"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { clearNotifications } from "@/lib/clearNotifications";
import { getNotification } from "@/lib/getNotification";
import { getNotifications } from "@/lib/getNotifications";
import { markNotificationsRead } from "@/lib/markNotificationsRead";
import { updateNotificationLines } from "@/lib/updateNotificationLines";
import type { NotificationDetail } from "@/types/notifications";

export const NOTIFICATIONS_QUERY_KEY = (organisationId: string) => ["notifications", organisationId];

/** Checked once a minute — a morning's alerts arrive once a day, so the
 * bell needs no faster than that, and a hidden tab doesn't poll at all. */
const REFRESH_MS = 60_000;

/** Your latest notifications and how many are unread. */
export function useNotifications(organisationId: string, limit: number) {
  return useQuery({
    queryKey: [...NOTIFICATIONS_QUERY_KEY(organisationId), "list", limit],
    enabled: organisationId !== "",
    refetchInterval: REFRESH_MS,
    queryFn: async () => {
      const result = await getNotifications(organisationId, limit);
      if (!result.ok) throw new Error(result.message);
      return result.list;
    },
  });
}

/** One notification, opened. */
export function useNotification(organisationId: string, notificationId: string) {
  return useQuery({
    queryKey: [...NOTIFICATIONS_QUERY_KEY(organisationId), "detail", notificationId],
    enabled: organisationId !== "" && notificationId !== "",
    queryFn: async () => {
      const result = await getNotification(organisationId, notificationId);
      if (!result.ok) throw new Error(result.message);
      return result.notification;
    },
  });
}

/** Marks one read (with an id) or all of them, then refreshes the bell. */
export function useMarkNotificationsRead(organisationId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (notificationId?: string) => {
      const result = await markNotificationsRead(organisationId, notificationId);
      if (!result.ok) throw new Error(result.message);
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: NOTIFICATIONS_QUERY_KEY(organisationId) }),
  });
}

/** Clears the bell: everything in it is hidden and counts as read. */
export function useClearNotifications(organisationId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const result = await clearNotifications(organisationId);
      if (!result.ok) throw new Error(result.message);
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: NOTIFICATIONS_QUERY_KEY(organisationId) }),
  });
}

/**
 * Marks people in a notification read or unread, or deletes them — shown
 * at once, and put back if the server refuses.
 */
export function useUpdateNotificationLines(organisationId: string, notificationId: string) {
  const queryClient = useQueryClient();
  const queryKey = [...NOTIFICATIONS_QUERY_KEY(organisationId), "detail", notificationId];
  return useMutation({
    mutationFn: async (change: { flagIds: string[]; action: "read" | "unread" | "remove" }) => {
      const result = await updateNotificationLines(organisationId, notificationId, change);
      if (!result.ok) throw new Error(result.message);
    },
    onMutate: async (change) => {
      await queryClient.cancelQueries({ queryKey });
      const previous = queryClient.getQueryData<NotificationDetail>(queryKey);
      const ids = new Set(change.flagIds);
      const now = new Date().toISOString();
      queryClient.setQueryData<NotificationDetail>(queryKey, (current) =>
        current && {
          ...current,
          lines:
            change.action === "remove"
              ? current.lines.filter((line) => !ids.has(line.flagId))
              : current.lines.map((line) =>
                  ids.has(line.flagId)
                    ? { ...line, viewedAt: change.action === "read" ? (line.viewedAt ?? now) : null }
                    : line,
                ),
        },
      );
      return { previous };
    },
    onError: (_error, _change, context) => {
      if (context?.previous) queryClient.setQueryData(queryKey, context.previous);
    },
  });
}

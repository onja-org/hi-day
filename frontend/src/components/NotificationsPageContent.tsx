"use client";

import { useCurrentOrganisation } from "@/hooks/useCurrentOrganisation";
import { useMarkNotificationsRead, useNotifications } from "@/hooks/useNotifications";
import { ErrorMessage } from "./ErrorMessage";
import { NotificationListItem } from "./NotificationListItem";
import { NotificationsEmpty } from "./NotificationsEmpty";
import { Spinner } from "./Spinner";

/** Every smart alert morning in your bell, newest first. */
export function NotificationsPageContent() {
  const organisation = useCurrentOrganisation().data;
  const organisationId = organisation ? String(organisation.id) : "";
  const listQuery = useNotifications(organisationId, 50);
  const markRead = useMarkNotificationsRead(organisationId);
  const unread = listQuery.data?.unreadCount ?? 0;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold text-primary-dark">Notifications</h1>
        {unread > 0 && (
          <button
            type="button"
            onClick={() => markRead.mutate(undefined)}
            disabled={markRead.isPending}
            className="h-11 cursor-pointer rounded-brand-sm border-2 border-ink px-4 font-semibold text-slate-900 hover:bg-cream disabled:cursor-not-allowed disabled:opacity-50"
          >
            Mark all as read
          </button>
        )}
      </div>

      <div className="rounded-lg border border-input-border bg-white p-2">
        {(listQuery.isPending || organisationId === "") && (
          <p className="flex items-center gap-2 px-3 py-6 text-slate-900">
            <Spinner className="text-primary-dark" />
            Loading…
          </p>
        )}
        {listQuery.isError && <ErrorMessage message="Could not load your notifications." />}
        {markRead.isError && <ErrorMessage message={markRead.error.message} />}
        {listQuery.isSuccess && listQuery.data.items.length === 0 && <NotificationsEmpty />}
        {listQuery.isSuccess && listQuery.data.items.length > 0 && (
          <ul className="flex flex-col divide-y divide-input-border">
            {listQuery.data.items.map((notification) => (
              <NotificationListItem key={notification.id} organisationId={organisationId} notification={notification} />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

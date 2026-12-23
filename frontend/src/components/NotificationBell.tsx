"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Bell } from "@phosphor-icons/react";
import { useMarkNotificationsRead, useNotifications } from "@/hooks/useNotifications";
import { ClearNotificationsButton } from "./ClearNotificationsButton";
import { ErrorMessage } from "./ErrorMessage";
import { NotificationListItem } from "./NotificationListItem";
import { NotificationsEmpty } from "./NotificationsEmpty";
import { Spinner } from "./Spinner";

type NotificationBellProps = { organisationId: string };

/** The header's bell: how many smart alert mornings are unread, and the latest few. */
export function NotificationBell({ organisationId }: NotificationBellProps) {
  const [open, setOpen] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const listQuery = useNotifications(organisationId, 5);
  const markRead = useMarkNotificationsRead(organisationId);
  const unread = listQuery.data?.unreadCount ?? 0;

  useEffect(() => {
    if (!open) return;
    function handleClickOutside(event: MouseEvent) {
      if (panelRef.current && !panelRef.current.contains(event.target as Node)) setOpen(false);
    }
    function handleEscape(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("keydown", handleEscape);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleEscape);
    };
  }, [open]);

  return (
    <div ref={panelRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-label={unread > 0 ? `Notifications, ${unread} unread` : "Notifications"}
        aria-expanded={open}
        className="relative flex size-9 cursor-pointer items-center justify-center rounded-full text-primary transition-colors duration-150 hover:bg-primary/10"
      >
        {/* Filled while anything is unread. */}
        <Bell size={22} weight={unread > 0 ? "fill" : "regular"} aria-hidden="true" />
        {unread > 0 && (
          <span
            aria-hidden="true"
            className="absolute -top-0.5 -right-0.5 flex min-w-5 items-center justify-center rounded-full border-2 border-white bg-error px-1 text-xs font-bold text-white"
          >
            {unread > 9 ? "9+" : unread}
          </span>
        )}
      </button>

      {open && (
        <div className="absolute top-full right-0 z-50 mt-2 flex w-80 max-w-screen flex-col rounded-lg border border-input-border bg-white shadow-lg">
          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b border-input-border px-4 py-3">
            <h2 className="text-sm font-semibold text-primary-dark">Notifications ({unread})</h2>
            <span className="flex items-center gap-3">
              {unread > 0 && (
                <button
                  type="button"
                  onClick={() => markRead.mutate(undefined)}
                  disabled={markRead.isPending}
                  className="cursor-pointer text-xs font-medium text-primary hover:underline disabled:cursor-not-allowed disabled:opacity-50"
                >
                  Mark all as read
                </button>
              )}
              {(listQuery.data?.items.length ?? 0) > 0 && <ClearNotificationsButton organisationId={organisationId} />}
            </span>
          </div>

          <div className="max-h-96 overflow-y-auto p-1">
            {listQuery.isPending && (
              <p className="flex items-center gap-2 px-3 py-6 text-sm text-slate-900">
                <Spinner className="text-primary-dark" />
                Loading…
              </p>
            )}
            {listQuery.isError && <ErrorMessage message="Could not load your notifications." />}
            {listQuery.isSuccess && listQuery.data.items.length === 0 && <NotificationsEmpty />}
            {listQuery.isSuccess && listQuery.data.items.length > 0 && (
              <ul className="flex flex-col">
                {listQuery.data.items.map((notification) => (
                  <NotificationListItem
                    key={notification.id}
                    organisationId={organisationId}
                    notification={notification}
                    onOpen={() => setOpen(false)}
                  />
                ))}
              </ul>
            )}
          </div>

          <Link
            href={`/organisations/${organisationId}/notifications`}
            onClick={() => setOpen(false)}
            className="border-t border-input-border px-4 py-3 text-center text-sm font-medium text-primary hover:underline"
          >
            See all notifications
          </Link>
        </div>
      )}
    </div>
  );
}

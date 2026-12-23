import Link from "next/link";
import clsx from "clsx";
import { CheckCircle } from "@phosphor-icons/react";
import { notificationSubtitle, notificationTitle } from "@/lib/notificationText";
import type { NotificationSummary } from "@/types/notifications";
import { NotificationTags } from "./NotificationTags";

type NotificationListItemProps = {
  organisationId: string;
  notification: NotificationSummary;
  onOpen?: () => void;
};

/**
 * One morning in the bell or on the Notifications page. Unread: blue dot,
 * bold title and a "New" tag. Viewed: greyed, with a green "Viewed" tick.
 */
export function NotificationListItem({ organisationId, notification, onOpen }: NotificationListItemProps) {
  const unread = notification.readAt === null;
  return (
    <li>
      <Link
        href={`/organisations/${organisationId}/notifications/${notification.id}`}
        onClick={onOpen}
        className={clsx(
          "flex gap-3 rounded-md px-3 py-2.5 transition-colors duration-150 hover:bg-cream",
          !unread && "opacity-60 hover:opacity-100",
        )}
      >
        <span
          aria-hidden="true"
          className={clsx("mt-1.5 size-2 shrink-0 rounded-full", unread && "bg-primary", !unread && "bg-transparent")}
        />
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex items-center justify-between gap-2">
            <span className={clsx("text-sm text-primary-dark", unread && "font-bold", !unread && "font-medium")}>
              {notificationTitle(notification)}
            </span>
            {unread ? (
              <span className="shrink-0 rounded-full bg-primary px-2 py-0.5 text-xs font-bold text-white">New</span>
            ) : (
              <span className="flex shrink-0 items-center gap-1 text-xs font-medium text-slate-900">
                <CheckCircle size={14} weight="fill" aria-hidden="true" className="text-mint" />
                Viewed
              </span>
            )}
          </span>
          <span className="text-xs text-slate-900/70">{notificationSubtitle(notification)}</span>
          <NotificationTags counts={notification.counts} />
        </span>
      </Link>
    </li>
  );
}

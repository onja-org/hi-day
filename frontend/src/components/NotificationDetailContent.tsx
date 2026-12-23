"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowLeft } from "@phosphor-icons/react";
import { useCurrentOrganisation } from "@/hooks/useCurrentOrganisation";
import { useMarkNotificationsRead, useNotification, useUpdateNotificationLines } from "@/hooks/useNotifications";
import { applyLineFilter, DEFAULT_LINE_FILTER } from "@/lib/notificationFilters";
import type { LineFilterState } from "@/lib/notificationFilters";
import { notificationSubtitle, notificationTitle, orderNotificationLines } from "@/lib/notificationText";
import type { NotificationLine } from "@/types/notifications";
import { ErrorMessage } from "./ErrorMessage";
import { NotificationLineFilters } from "./NotificationLineFilters";
import { NotificationLineList } from "./NotificationLineList";
import { Spinner } from "./Spinner";

type NotificationDetailContentProps = { notificationId: string };

/** One smart alerts morning, opened as an inbox: a row per person to work through. Opening it marks it read. */
export function NotificationDetailContent({ notificationId }: NotificationDetailContentProps) {
  const organisation = useCurrentOrganisation().data;
  const organisationId = organisation ? String(organisation.id) : "";
  const query = useNotification(organisationId, notificationId);
  const { mutate: markRead } = useMarkNotificationsRead(organisationId);
  const updateLines = useUpdateNotificationLines(organisationId, notificationId);
  // Rows opened during this visit stay as they were until the next one.
  const [openedHere, setOpenedHere] = useState<ReadonlySet<string>>(() => new Set());
  const [filter, setFilter] = useState<LineFilterState>(DEFAULT_LINE_FILTER);
  const unread = query.data?.readAt === null;

  useEffect(() => {
    if (unread) markRead(notificationId);
  }, [unread, notificationId, markRead]);

  const allLines = query.data ? orderNotificationLines(query.data.lines) : [];
  const isRead = (line: NotificationLine) => line.viewedAt !== null && !openedHere.has(line.flagId);
  const lines = applyLineFilter(allLines, filter, isRead);

  function apply(flagIds: string[], action: "read" | "unread" | "remove") {
    updateLines.mutate({ flagIds, action });
    // A deliberate choice shows straight away.
    setOpenedHere((previous) => new Set([...previous].filter((id) => !flagIds.includes(id))));
  }

  function open(line: NotificationLine) {
    if (line.viewedAt !== null) return;
    updateLines.mutate({ flagIds: [line.flagId], action: "read" });
    setOpenedHere((previous) => new Set(previous).add(line.flagId));
  }

  return (
    <div className="flex flex-col gap-6">
      <Link
        href={`/organisations/${organisationId}/notifications`}
        className="flex items-center gap-1 self-start text-sm font-medium text-primary hover:underline"
      >
        <ArrowLeft size={16} aria-hidden="true" />
        All notifications
      </Link>

      {query.isPending && (
        <p className="flex items-center gap-2 text-slate-900">
          <Spinner className="text-primary-dark" />
          Loading…
        </p>
      )}
      {query.isError && <ErrorMessage message={query.error.message} />}
      {updateLines.isError && <ErrorMessage message={updateLines.error.message} />}

      {query.isSuccess && (
        <>
          <header className="flex flex-col gap-2">
            <h1 className="text-2xl font-semibold text-primary-dark">{notificationTitle(query.data)}</h1>
            <p className="text-slate-900/70">{notificationSubtitle(query.data)}</p>
          </header>

          <NotificationLineFilters lines={allLines} filter={filter} onChange={setFilter} />

          <NotificationLineList
            // A new filter starts again from page 1, with nothing ticked.
            key={`${filter.kind}:${filter.unreadOnly}`}
            lines={lines}
            emptyMessage={allLines.length === 0 || filter.unreadOnly ? "up-to-date" : "filter"}
            isRead={isRead}
            onOpen={open}
            onAction={apply}
          />
        </>
      )}
    </div>
  );
}

"use client";

import { useState } from "react";
import { selectLines, selectionState } from "@/lib/notificationSelection";
import type { LineFilter } from "@/lib/notificationSelection";
import { paginateRows } from "@/lib/paginateRows";
import type { NotificationLine } from "@/types/notifications";
import { NotificationLineRow } from "./NotificationLineRow";
import { NotificationLinesToolbar } from "./NotificationLinesToolbar";
import { NotificationsEmpty } from "./NotificationsEmpty";
import { ReportsTableFooter } from "./reports/ReportsTableFooter";

type LineAction = "read" | "unread" | "remove";

type NotificationLineListProps = {
  /** The rows the filter keeps, in order. */
  lines: NotificationLine[];
  /** Why there are none: nothing at all / nothing unread, or nothing in this filter. */
  emptyMessage: "up-to-date" | "filter";
  isRead: (line: NotificationLine) => boolean;
  onOpen: (line: NotificationLine) => void;
  onAction: (flagIds: string[], action: LineAction) => void;
};

/**
 * The list itself: toolbar, a page of rows, and pagination. Ticks belong
 * to the page in view, as in an inbox. Keyed by the filter, so changing it
 * starts again from page 1 with nothing ticked.
 */
export function NotificationLineList({ lines, emptyMessage, isRead, onOpen, onAction }: NotificationLineListProps) {
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [perPage, setPerPage] = useState(25);
  const [requestedPage, setRequestedPage] = useState(1);
  const pageCount = Math.max(1, Math.ceil(lines.length / perPage));
  // Clamped, so deleting the last rows of the last page falls back a page.
  const page = Math.min(requestedPage, pageCount);
  const pageLines = paginateRows(lines, page, perPage);

  function goTo(nextPage: number) {
    setRequestedPage(nextPage);
    setSelected(new Set());
  }
  function act(flagIds: string[], action: LineAction) {
    if (flagIds.length === 0) return;
    onAction(flagIds, action);
    if (action === "remove") setSelected((previous) => new Set([...previous].filter((id) => !flagIds.includes(id))));
  }
  function toggle(flagId: string) {
    setSelected((previous) => {
      const next = new Set(previous);
      if (next.has(flagId)) next.delete(flagId);
      else next.add(flagId);
      return next;
    });
  }

  return (
    <>
      <section className="overflow-hidden rounded-lg border border-input-border bg-white">
        <NotificationLinesToolbar
          state={selectionState(selected.size, pageLines.length)}
          selectedCount={selected.size}
          selectedAllRead={pageLines.filter((line) => selected.has(line.flagId)).every(isRead)}
          range={{
            from: lines.length === 0 ? 0 : (page - 1) * perPage + 1,
            to: Math.min(page * perPage, lines.length),
            total: lines.length,
          }}
          onSelect={(choice: LineFilter) => setSelected(new Set(selectLines(pageLines, choice, isRead)))}
          onAction={(action) => act([...selected], action)}
        />
        {lines.length === 0 && emptyMessage === "up-to-date" && <NotificationsEmpty />}
        {lines.length === 0 && emptyMessage === "filter" && (
          <p className="px-4 py-8 text-center text-sm text-slate-900/70">Nobody left in this filter.</p>
        )}
        {lines.length > 0 && (
          <ul>
            {pageLines.map((line) => (
              <NotificationLineRow
                key={line.flagId}
                line={line}
                read={isRead(line)}
                selected={selected.has(line.flagId)}
                onToggleSelected={() => toggle(line.flagId)}
                onOpen={() => onOpen(line)}
                onAction={(action) => act([line.flagId], action)}
              />
            ))}
          </ul>
        )}
      </section>
      {lines.length > 0 && (
        <ReportsTableFooter
          totalRows={lines.length}
          perPage={perPage}
          onPerPageChange={(value) => {
            setPerPage(value);
            goTo(1);
          }}
          page={page}
          pageCount={pageCount}
          onPageChange={goTo}
          showPrevNext
          condensePages={pageCount > 7}
        />
      )}
    </>
  );
}

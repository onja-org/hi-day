import Link from "next/link";
import clsx from "clsx";
import { ArrowDown, ArrowUp, Clock, EnvelopeOpen, EnvelopeSimple, Trash } from "@phosphor-icons/react";
import { isWeekly, lineButton, lineLabel, lineMessage, lineTeams } from "@/lib/notificationLineText";
import type { NotificationLine } from "@/types/notifications";

type NotificationLineRowProps = {
  line: NotificationLine;
  read: boolean;
  selected: boolean;
  onToggleSelected: () => void;
  onOpen: () => void;
  onAction: (action: "read" | "unread" | "remove") => void;
};

/**
 * One flagged person, as an inbox row: checkbox, name, coloured label, the
 * subject and a plain-words preview. Unread rows have a bold name on
 * white; read ones are greyed. Hovering or focusing the row shows delete and read/unread
 * buttons over its end, with one to their timesheet (or, for non-work time,
 * the Apps & URLs report).
 */
export function NotificationLineRow({ line, read, selected, onToggleSelected, onOpen, onAction }: NotificationLineRowProps) {
  return (
    <li
      className={clsx(
        "group relative flex items-center gap-2 border-b border-input-border px-2 transition-colors duration-150 hover:z-10 hover:shadow-md",
        selected && "bg-volt-tint",
        !selected && read && "bg-chalk",
        !selected && !read && "bg-white",
      )}
    >
      <input
        type="checkbox"
        aria-label={`Select ${line.name}`}
        checked={selected}
        onChange={onToggleSelected}
        className="m-2 size-4 shrink-0 cursor-pointer accent-primary"
      />
      <Link
        href={line.path}
        onClick={onOpen}
        className="flex min-w-0 flex-1 flex-col gap-0.5 py-2 pr-2 sm:flex-row sm:items-center sm:gap-3"
      >
        <span
          className={clsx("truncate text-sm sm:w-40 sm:shrink-0", !read && "font-bold text-primary-dark", read && "text-slate-900/70")}
        >
          {line.name}
          {!read && <span className="sr-only"> (unread)</span>}
        </span>
        <span className="flex min-w-0 flex-1 items-center gap-2 text-sm">
          {/* A fixed-width column, so every message starts at the same point. */}
          <span className="flex w-32 shrink-0 items-center gap-1">
            <span
              className={clsx(
                "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-bold text-primary-dark",
                line.alert === "under_hours" && "bg-punch-tint",
                line.alert === "over_hours" && "bg-sun-tint",
                line.alert === "non_work" && "bg-volt-tint",
              )}
            >
              {line.alert === "under_hours" && <ArrowDown size={12} weight="bold" aria-hidden="true" className="text-punch" />}
              {line.alert === "over_hours" && <ArrowUp size={12} weight="bold" aria-hidden="true" className="text-primary-dark" />}
              {line.alert === "non_work" && <Clock size={12} weight="bold" aria-hidden="true" className="text-volt" />}
              {lineLabel(line)}
            </span>
            {isWeekly(line) && (
              <span className="rounded-full border border-input-border bg-white px-1.5 text-xs font-semibold text-slate-900/70">
                Week
              </span>
            )}
          </span>
          <span className="min-w-0 truncate">
            {/* A plain message, like a notification; only the name is bold while unread. */}
            <span className={clsx(!read && "text-primary-dark", read && "text-slate-900/80")}>{lineMessage(line)}</span>
            <span className="text-slate-900/50"> · {lineTeams(line)}</span>
          </span>
        </span>
      </Link>

      {/* Over the end of the row, as in an inbox, so the text can run to the edge. */}
      <span
        className={clsx(
          "absolute inset-y-0 right-0 flex items-center gap-1 pr-2 pl-4 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100",
          selected && "bg-volt-tint",
          !selected && read && "bg-chalk",
          !selected && !read && "bg-white",
        )}
      >
        <Link
          href={lineButton(line).href}
          onClick={onOpen}
          className="mr-1 rounded-brand-sm border border-input-border bg-white px-2 py-0.5 text-xs font-semibold whitespace-nowrap text-slate-900 hover:bg-cream"
        >
          {lineButton(line).label}
        </Link>
        <button
          type="button"
          title={read ? "Mark as unread" : "Mark as read"}
          aria-label={`${read ? "Mark as unread" : "Mark as read"}: ${line.name}`}
          onClick={() => onAction(read ? "unread" : "read")}
          className="flex size-8 cursor-pointer items-center justify-center rounded-full text-slate-900 hover:bg-cream"
        >
          {read ? <EnvelopeSimple size={18} aria-hidden="true" /> : <EnvelopeOpen size={18} aria-hidden="true" />}
        </button>
        <button
          type="button"
          title="Delete"
          aria-label={`Delete: ${line.name}`}
          onClick={() => onAction("remove")}
          className="flex size-8 cursor-pointer items-center justify-center rounded-full text-slate-900 hover:bg-cream"
        >
          <Trash size={18} aria-hidden="true" />
        </button>
      </span>
    </li>
  );
}

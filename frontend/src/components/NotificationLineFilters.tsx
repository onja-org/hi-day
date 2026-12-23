import clsx from "clsx";
import { lineFilterOptions } from "@/lib/notificationFilters";
import type { LineFilterState } from "@/lib/notificationFilters";
import type { NotificationLine } from "@/types/notifications";

type NotificationLineFiltersProps = {
  lines: NotificationLine[];
  filter: LineFilterState;
  onChange: (filter: LineFilterState) => void;
};

/** Chips to narrow the list to one kind of alert, coloured like its label, and an unread-only switch. */
export function NotificationLineFilters({ lines, filter, onChange }: NotificationLineFiltersProps) {
  return (
    <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Filter people">
      {lineFilterOptions(lines).map((option) => {
        const active = filter.kind === option.kind;
        return (
          <button
            key={option.kind}
            type="button"
            aria-pressed={active}
            onClick={() => onChange({ ...filter, kind: option.kind })}
            className={clsx(
              "cursor-pointer rounded-full border px-3 py-1 text-xs font-semibold text-primary-dark transition-colors duration-150",
              active && "border-ink",
              !active && "border-input-border hover:border-ink/40",
              option.alert === null && active && "bg-cream",
              option.alert === null && !active && "bg-white",
              option.alert === "under_hours" && "bg-punch-tint",
              option.alert === "over_hours" && "bg-sun-tint",
              option.alert === "non_work" && "bg-volt-tint",
            )}
          >
            {option.label} <span className="font-normal">({option.count})</span>
          </button>
        );
      })}
      <label className="ml-auto flex cursor-pointer items-center gap-2 text-sm text-slate-900">
        <input
          type="checkbox"
          checked={filter.unreadOnly}
          onChange={(event) => onChange({ ...filter, unreadOnly: event.target.checked })}
          className="size-4 accent-primary"
        />
        Unread only
      </label>
    </div>
  );
}

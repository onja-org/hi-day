"use client";

import { useEffect, useRef, useState } from "react";
import { CaretDown, EnvelopeOpen, EnvelopeSimple, Trash } from "@phosphor-icons/react";
import type { LineFilter } from "@/lib/notificationSelection";

type NotificationLinesToolbarProps = {
  state: "none" | "some" | "all";
  selectedCount: number;
  /** Every ticked row is already read — then the one button offers "Mark as unread". */
  selectedAllRead: boolean;
  /** The rows in view, for "1–25 of 145". */
  range: { from: number; to: number; total: number };
  onSelect: (filter: LineFilter) => void;
  onAction: (action: "read" | "unread" | "remove") => void;
};

const FILTERS: { filter: LineFilter; label: string }[] = [
  { filter: "all", label: "All" },
  { filter: "none", label: "None" },
  { filter: "read", label: "Read" },
  { filter: "unread", label: "Unread" },
];

/** Above the list, as in an inbox: select-all with a menu, then what to do with the ticked rows. */
export function NotificationLinesToolbar({
  state,
  selectedCount,
  selectedAllRead,
  range,
  onSelect,
  onAction,
}: NotificationLinesToolbarProps) {
  const checkboxRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    if (checkboxRef.current) checkboxRef.current.indeterminate = state === "some";
  }, [state]);

  useEffect(() => {
    if (!menuOpen) return;
    const close = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setMenuOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [menuOpen]);

  // One read/unread button, as in an inbox: "Mark as read" while any ticked
  // row is unread, "Mark as unread" once they're all read.
  const actions = [
    { action: "remove" as const, label: "Delete", Icon: Trash },
    selectedAllRead
      ? { action: "unread" as const, label: "Mark as unread", Icon: EnvelopeSimple }
      : { action: "read" as const, label: "Mark as read", Icon: EnvelopeOpen },
  ];

  return (
    <div className="flex min-h-12 flex-wrap items-center gap-1 border-b border-input-border px-2 py-1">
      <div ref={menuRef} className="relative flex items-center rounded-md hover:bg-cream">
        <input
          ref={checkboxRef}
          type="checkbox"
          aria-label={state === "all" ? "Unselect all" : "Select all"}
          checked={state === "all"}
          onChange={() => onSelect(state === "none" ? "all" : "none")}
          className="m-2 size-4 cursor-pointer accent-primary"
        />
        <button
          type="button"
          aria-label="Select by"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((open) => !open)}
          className="cursor-pointer py-2 pr-1.5 text-slate-900/70"
        >
          <CaretDown size={12} aria-hidden="true" />
        </button>
        {menuOpen && (
          <ul className="absolute top-full left-0 z-20 mt-1 w-32 rounded-lg border border-input-border bg-white py-1 shadow-lg">
            {FILTERS.map(({ filter, label }) => (
              <li key={filter}>
                <button
                  type="button"
                  onClick={() => {
                    onSelect(filter);
                    setMenuOpen(false);
                  }}
                  className="w-full cursor-pointer px-3 py-1.5 text-left text-sm text-slate-900 hover:bg-cream"
                >
                  {label}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {selectedCount > 0 &&
        actions.map(({ action, label, Icon }) => (
          <button
            key={action}
            type="button"
            title={label}
            aria-label={`${label} (${selectedCount})`}
            onClick={() => onAction(action)}
            className="flex size-9 cursor-pointer items-center justify-center rounded-full text-slate-900 hover:bg-cream"
          >
            <Icon size={18} aria-hidden="true" />
          </button>
        ))}

      <span className="ml-auto pr-2 text-xs text-slate-900/70">
        {selectedCount > 0 ? `${selectedCount} selected` : `${range.from}–${range.to} of ${range.total}`}
      </span>
    </div>
  );
}

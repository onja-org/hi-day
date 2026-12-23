"use client";

import { useState } from "react";
import { useClearNotifications } from "@/hooks/useNotifications";

type ClearNotificationsButtonProps = { organisationId: string };

/** "Clear all", asking once first — cleared notifications don't come back to the bell. */
export function ClearNotificationsButton({ organisationId }: ClearNotificationsButtonProps) {
  const [confirming, setConfirming] = useState(false);
  const clear = useClearNotifications(organisationId);

  if (!confirming) {
    return (
      <button
        type="button"
        onClick={() => setConfirming(true)}
        className="cursor-pointer text-xs font-medium text-primary hover:underline"
      >
        Clear all
      </button>
    );
  }

  return (
    <span className="flex items-center gap-2 text-xs text-slate-900">
      <span>Clear all?</span>
      <button
        type="button"
        onClick={() => clear.mutate(undefined, { onSettled: () => setConfirming(false) })}
        disabled={clear.isPending}
        className="cursor-pointer rounded-brand-sm border-2 border-ink bg-error px-2 py-0.5 font-bold text-white hover:bg-error/90 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {clear.isPending ? "Clearing…" : "Yes, clear"}
      </button>
      <button
        type="button"
        onClick={() => setConfirming(false)}
        className="cursor-pointer font-medium text-primary hover:underline"
      >
        Cancel
      </button>
    </span>
  );
}

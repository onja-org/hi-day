import { stoppedBecause } from "@/lib/stoppedBecause";
import type { TimeEntryListItem } from "@/types/timeEntry";

interface StoppedByHiDayTagProps {
  entry: Pick<TimeEntryListItem, "stopReason">;
}

/** Why Hi Day, not the person, ended an entry — idle, sleep, a limit… */
export function StoppedByHiDayTag({ entry }: StoppedByHiDayTagProps) {
  const stopped = stoppedBecause(entry);
  if (!stopped) return null;

  return (
    <span
      title={stopped.reason ?? undefined}
      className="rounded-full bg-cream px-2 py-0.5 text-xs text-primary-dark"
    >
      {stopped.reason ? `${stopped.label}: ${stopped.reason}` : stopped.label}
    </span>
  );
}

"use client";

import { useState, type MouseEvent } from "react";
import { timeRangeFromParts, timeRangeToParts } from "@/lib/timeRangeParts";
import {
  dateKeyInZone,
  timezoneAbbreviation,
  timezoneTooltip,
  wallClockToInstant,
} from "@/lib/timezone";
import type { TimeRangeParts } from "@/lib/timeRangeParts";
import type { TimeEntryFieldErrors } from "@/lib/timeEntryFieldErrors";
import { TextField } from "@/components/ui/form/TextField";

type TimeEntryTimeFieldsProps = {
  /** ISO instants, or undefined to leave the fields empty. */
  startedAt?: string;
  /** The timesheet's zone: the times are shown in it, typed in it, and the
   * form is told which it is — so they match the rows on screen. */
  zone: string;
  endedAt?: string | null;
  /** The timer is still ticking, so there is no end to set yet. A *paused*
   * entry isn't this: it can be given an end, which closes it. */
  isTicking: boolean;
  /** Shown under whichever field is at fault — see `timeEntryFieldErrors`. */
  errors?: TimeEntryFieldErrors;
  /** Both current values as ISO instants, or "" while unfilled, so the
   * form can judge them as they are typed. */
  onChange?: (startedAt: string, endedAt: string) => void;
};

/** A typed `YYYY-MM-DDTHH:mm` as the instant it means in `zone`. */
function toInstant(wallClock: string, zone: string): string {
  return wallClock === "" ? "" : wallClockToInstant(wallClock, zone).toISOString();
}

/** Opens a field's picker from a click anywhere on it, not just the small
 * icon at its edge. Typing into it is unaffected. */
function openPicker(event: MouseEvent<HTMLInputElement>): void {
  try {
    event.currentTarget.showPicker();
  } catch {
    // No picker to show, or one already open — the field still takes typing.
  }
}

/** The one date and the two times of day a time entry is written as. */
export function TimeEntryTimeFields({
  startedAt,
  endedAt,
  zone,
  isTicking,
  errors,
  onChange,
}: TimeEntryTimeFieldsProps) {
  const [today] = useState(() => dateKeyInZone(new Date(), zone));
  // A new entry opens on today, the day it almost always belongs to; an
  // existing one keeps its own. Neither fills in a time.
  const [parts, setParts] = useState(() => {
    const initial = timeRangeToParts(startedAt, endedAt, zone);
    return initial.date === "" ? { ...initial, date: today } : initial;
  });

  const rangeError = errors?.range;
  const range = timeRangeFromParts(parts);
  const startInstant = toInstant(range.startedAt, zone);
  const endInstant = toInstant(range.endedAt, zone);
  // Named for the entry's own date, so a zone that changes its clocks
  // reads as it did that day.
  const zoneAt = startInstant ? new Date(startInstant) : new Date();

  function change(field: keyof TimeRangeParts, value: string): void {
    const next = { ...parts, [field]: value };
    setParts(next);
    const updated = timeRangeFromParts(next);
    onChange?.(
      toInstant(updated.startedAt, zone),
      isTicking ? "" : toInstant(updated.endedAt, zone),
    );
  }

  return (
    <div className="flex flex-col gap-5">
      <TextField
        label="Date"
        type="date"
        max={today}
        required
        invalid={rangeError !== undefined || errors?.startedAt !== undefined}
        value={parts.date}
        onChange={(event) => change("date", event.target.value)}
        onClick={openPicker}
        inputClassName="cursor-pointer"
      />

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <TextField
          label="From"
          type="time"
          required
          invalid={rangeError !== undefined}
          error={errors?.startedAt}
          value={parts.startTime}
          onChange={(event) => change("startTime", event.target.value)}
          onClick={openPicker}
          inputClassName="cursor-pointer"
        />

        {isTicking ? (
          <p className="self-center text-sm text-slate-900/60">
            This timer is still running, so it has no end time yet — stop it
            to set one.
          </p>
        ) : (
          <TextField
            label="To"
            type="time"
            required
            error={errors?.endedAt ?? rangeError}
            hint={range.endsNextDay ? "Ends the next day." : undefined}
            value={parts.endTime}
            onChange={(event) => change("endTime", event.target.value)}
            onClick={openPicker}
            inputClassName="cursor-pointer"
          />
        )}
      </div>

      <p className="text-sm text-slate-900/60">
        Times are in {timezoneAbbreviation(zone, zoneAt)}:{" "}
        {timezoneTooltip(zone, zoneAt)}.
      </p>

      <input type="hidden" name="startedAt" value={startInstant} />
      {!isTicking && (
        <input type="hidden" name="endedAt" value={endInstant} />
      )}
    </div>
  );
}

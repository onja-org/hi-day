"use client";

import clsx from "clsx";
import { format, getDay, startOfWeek } from "date-fns";
import { useMemo, useState } from "react";
import {
  Calendar,
  dateFnsLocalizer,
  type EventProps,
  type Formats,
} from "react-big-calendar";
import {
  buildCalendarEvents,
  type CalendarEvent,
} from "@/lib/buildCalendarEvents";
import { useOrganisationWeekStart } from "@/hooks/useOrganisationWeekStart";
import { asZonedWallClock } from "@/lib/timezone";
import { weekStartsOnIndex } from "@/lib/weekStartsOnIndex";
import { formatTimeOfDay } from "@/lib/formatTimeOfDay";
import type { TimeEntryListItem } from "@/types/timeEntry";
import {
  PROJECT_COLOUR_BG_CLASSES,
  PROJECT_COLOUR_BG_MUTED_CLASSES,
} from "./ProjectColourBadge";
import { TimeEntryDetailModal } from "./TimeEntryDetailModal";

type TimesheetCalendarGridProps = {
  organisationId: string;
  entries: TimeEntryListItem[];
  /** Events are shifted to this zone's wall clock for layout — see
   * `asZonedWallClock`. */
  zone: string;
  start: Date;
  now: Date;
};

const GRID_START_TIME = new Date(1970, 0, 1, 6, 0, 0);

const formats: Formats = {
  timeGutterFormat: (date) => formatTimeOfDay(date),
  dayFormat: (date) =>
    date.toLocaleDateString([], { weekday: "short", day: "numeric" }),
  eventTimeRangeFormat: () => "",
};

function CalendarEventContent({ event }: EventProps<CalendarEvent>) {
  if (event.kind === "paused") return null;

  const timeLabel = `${formatTimeOfDay(event.start)} - ${formatTimeOfDay(event.end)}`;
  const projectLabel = event.taskName
    ? `${event.taskName} - ${event.projectName}`
    : event.projectName;

  return (
    <div className="flex h-full flex-col gap-y-1 overflow-hidden text-white">
      <span className="text-xs leading-tight font-medium">{timeLabel}</span>
      <span className="capitalize text-xs leading-tight">{projectLabel}</span>
    </div>
  );
}

export function TimesheetCalendarGrid({
  organisationId,
  entries,
  zone,
  start,
  now,
}: TimesheetCalendarGridProps) {
  const [selectedEntryId, setSelectedEntryId] = useState<string | null>(null);
  const weekStartsOn = weekStartsOnIndex(useOrganisationWeekStart());
  // Not at module scope: react-big-calendar takes the week's first day from
  // the localizer, and the organisation can change it.
  const localizer = useMemo(
    () =>
      dateFnsLocalizer({
        format,
        getDay,
        startOfWeek: (date: Date) => startOfWeek(date, { weekStartsOn }),
        locales: {},
      }),
    [weekStartsOn],
  );
  const events = useMemo(
    () => buildCalendarEvents(entries, now, zone),
    [entries, now, zone],
  );
  // Resolved from the live `entries` rather than stored, so the card can't
  // outlive its entry — after an edit the list refetches and this picks up
  // the new values, and after a delete it resolves to nothing.
  const selectedEntry =
    entries.find((entry) => entry.id === selectedEntryId) ?? null;

  return (
    <div className="overflow-x-auto rounded-lg border border-input-border">
      <div className="h-calendar-grid">
        <Calendar
          localizer={localizer}
          events={events}
          date={asZonedWallClock(start, zone)}
          getNow={() => asZonedWallClock(now, zone)}
          min={GRID_START_TIME}
          view="week"
          views={["week"]}
          toolbar={false}
          formats={formats}
          components={{ event: CalendarEventContent }}
          onSelectEvent={(event: CalendarEvent) => setSelectedEntryId(event.entryId)}
          eventPropGetter={(event: CalendarEvent) => ({
            className: clsx(
              "cursor-pointer",
              event.kind === "work"
                ? PROJECT_COLOUR_BG_CLASSES[event.projectColour]
                : PROJECT_COLOUR_BG_MUTED_CLASSES[event.projectColour],
            ),
          })}
        />
      </div>

      {selectedEntry && (
        <TimeEntryDetailModal
          organisationId={organisationId}
          zone={zone}
          entry={selectedEntry}
          onClose={() => setSelectedEntryId(null)}
        />
      )}
    </div>
  );
}

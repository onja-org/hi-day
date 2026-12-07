"use client";

import { useProjectsEnabled } from "@/hooks/useProjectsEnabled";
import { formatTimeInZone } from "@/lib/timezone";
import { formatElapsed } from "@/lib/formatElapsed";
import { activityCoverageLabel } from "@/lib/activityCoverageLabel";
import { idleShareLabel } from "@/lib/idleShareLabel";
import { recordedOffline } from "@/lib/recordedOffline";
import type { TimeEntryListItem } from "@/types/timeEntry";
import { entryProjectColour, entryTitle } from "@/lib/entryProjectDisplay";
import { EntryLocationLine } from "./EntryLocationLine";
import { InputCountsLine } from "./InputCountsLine";
import { ProjectAvatar } from "./ProjectAvatar";
import { RunningEntryDuration } from "./RunningEntryDuration";
import { RunningEntryTimeRange } from "./RunningEntryTimeRange";
import { TimeEntryActionsMenu } from "./TimeEntryActionsMenu";

type TimesheetEntryRowProps = {
  organisationId: string;
  entry: TimeEntryListItem;
  zone: string;
  onEdit: (entry: TimeEntryListItem) => void;
  isSelected: boolean;
  onToggleSelected: (entryId: string) => void;
};

/** One entry's row: project identity, duration, clock times, Actions menu. */
export function TimesheetEntryRow({
  organisationId,
  entry,
  zone,
  onEdit,
  isSelected,
  onToggleSelected,
}: TimesheetEntryRowProps) {
  const projectsEnabled = useProjectsEnabled();
  const title = entryTitle(entry);
  const coverageLabel = activityCoverageLabel(entry);
  const idleLabel = idleShareLabel(entry);
  const offline = recordedOffline(entry);

  return (
    <tr className="border-b border-input-border last:border-b-0">
      <td className="px-3 py-3">
        <input
          type="checkbox"
          checked={isSelected}
          onChange={() => onToggleSelected(entry.id)}
          aria-label={`Select ${title && `${title} `}entry starting ${formatTimeInZone(entry.startedAt, zone)}`}
          className="h-4 w-4 cursor-pointer accent-primary"
        />
      </td>
      {projectsEnabled && (
        <td className="px-3 py-3">
          <span className="flex items-center gap-3">
            {entry.projectId !== null && (
              <ProjectAvatar name={title} colour={entryProjectColour(entry)} />
            )}
            <span className="flex flex-col">
              <span className="font-medium text-primary-dark">{title}</span>
              {/* An entry with no project has no task either, so a "No task"
                  line under it would only be noise. */}
              {(entry.projectId !== null || entry.taskName !== null) && (
                <span className="text-xs text-slate-900/60">
                  {entry.taskName ?? "No task"}
                </span>
              )}
            </span>
          </span>
        </td>
      )}
      {/* Null is "nothing measured", which a bare 0% would misreport. An
          entry that does carry a percentage keeps it even once recording is
          off, and is labelled when it covers materially less than the
          entry. */}
      <td className="px-3 py-3 tabular-nums text-slate-900">
        {entry.activePercentage === null ? (
          entry.activityRecorded === false ? (
            <span className="text-xs text-slate-900/60">
              Activity not recorded
            </span>
          ) : (
            <span className="text-slate-900/40">—</span>
          )
        ) : (
          <span className="flex flex-col">
            <span>{entry.activePercentage}%</span>
            {coverageLabel && (
              <span className="text-xs text-slate-900/60">
                {coverageLabel}
              </span>
            )}
            <InputCountsLine counts={entry.inputCounts} />
          </span>
        )}
      </td>
      {/* The badge says the entry contains kept idle time; the line under
          it says how much. */}
      <td className="px-3 py-3 text-slate-900">
        {entry.type === "idle" || entry.type === "resumed" ? (
          <span className="flex flex-col items-start gap-1">
            <span className="rounded-full bg-cream px-2 py-0.5 text-xs text-primary-dark capitalize">
              {entry.type}
            </span>
            {idleLabel && (
              <span className="text-xs text-slate-900/60">{idleLabel}</span>
            )}
          </span>
        ) : (
          <span className="text-slate-900/40">—</span>
        )}
      </td>
      {/* Entries are entirely hand-entered or entirely tracked — no partial
          manual time exists here — so this is 100% or 0%, not a proportion. */}
      <td className="px-3 py-3 tabular-nums text-slate-900">
        {entry.source === "manual" ? "100%" : "0%"}
      </td>
      <td className="px-3 py-3 tabular-nums text-slate-900">
        {entry.durationSeconds === null ? (
          <RunningEntryDuration entry={entry} />
        ) : (
          formatElapsed(entry.durationSeconds * 1000)
        )}
      </td>
      {/* The late tag sits with the times because it is about them: when
          they reached the server, against when they say they happened. */}
      <td className="px-3 py-3 text-slate-900">
        <span className="flex flex-col items-start gap-0.5">
          <span className="whitespace-nowrap">
            {entry.endedAt
              ? `${formatTimeInZone(entry.startedAt, zone)} – ${formatTimeInZone(entry.endedAt, zone)}`
              : <RunningEntryTimeRange startedAt={entry.startedAt} zone={zone} />}
          </span>
          <EntryLocationLine
            start={entry.startLocation}
            stop={entry.stopLocation}
          />
          {offline && (
            <span
              title={offline.explanation}
              className="rounded-full bg-cream px-2 py-0.5 text-xs text-primary-dark"
            >
              {offline.label}
            </span>
          )}
          {entry.stoppedLostContact && (
            <span
              title="Hi Day stopped this web timer because the page stopped checking in, at its last contact."
              className="rounded-full bg-cream px-2 py-0.5 text-xs text-primary-dark"
            >
              Stopped: lost contact
            </span>
          )}
        </span>
      </td>
      <td className="px-3 py-3 text-right">
        <TimeEntryActionsMenu
          organisationId={organisationId}
          entry={entry}
          onEdit={onEdit}
        />
      </td>
    </tr>
  );
}

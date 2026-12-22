"use client";

import { useState } from "react";
import { ClockIcon, FunnelIcon } from "@phosphor-icons/react";
import clsx from "clsx";
import { useSearchParams } from "next/navigation";
import { useActiveMembers } from "@/hooks/useActiveMembers";
import { useCanViewOthers } from "@/hooks/useCanViewOthers";
import { useCurrentOrganisation } from "@/hooks/useCurrentOrganisation";
import { useMyProfile } from "@/hooks/useMyProfile";
import { useMyProjects } from "@/hooks/useMyProjects";
import { useProjectsEnabled } from "@/hooks/useProjectsEnabled";
import { useReportTimezone } from "@/hooks/useReportTimezone";
import { useViewerTimezone } from "@/hooks/useViewerTimezone";
import { useTimeEntries } from "@/hooks/useTimeEntries";
import { entriesToCsv } from "@/lib/entriesToCsv";
import { entriesToPdf } from "@/lib/entriesToPdf";
import { parseTimesheetLink } from "@/lib/parseTimesheetLink";
import { getCustomDateRange } from "@/lib/getCustomDateRange";
import { dateKeyInZone, detectTimezone } from "@/lib/timezone";
import type { TimezoneSource } from "@/lib/timezone";
import {
  EMPTY_TIMESHEET_FILTERS,
  countActiveFilters,
  filterTimeEntries,
  projectFilterOptions,
} from "@/lib/timesheetFilters";
import type { TimesheetFilters } from "@/lib/timesheetFilters";
import { getTimesheetDateRange } from "@/lib/getTimesheetDateRange";
import { getWeekRange } from "@/lib/getWeekRange";
import { useOrganisationWeekStart } from "@/hooks/useOrganisationWeekStart";
import type { DateRangePreset } from "@/types/dateRange";
import { ErrorMessage } from "@/components/ErrorMessage";
import { ExportButtons } from "@/components/ExportButtons";
import { Spinner } from "@/components/Spinner";
import { TimeEntryFormModal } from "@/components/TimeEntryFormModal";
import { TimesheetCalendarGrid } from "@/components/TimesheetCalendarGrid";
import { TimesheetDailyView } from "@/components/TimesheetDailyView";
import { TimesheetFilterPanel } from "@/components/TimesheetFilterPanel";
import { TimesheetWeeklyMatrix } from "@/components/TimesheetWeeklyMatrix";
import { WeekNavigator } from "@/components/WeekNavigator";
import { SearchableSelect } from "@/components/SearchableSelect";
import { memberOptions } from "@/components/TimesheetFilterPanel";
import { TimezoneSelect } from "@/components/TimezoneSelect";
import type { TimezoneOption } from "@/components/TimezoneSelect";

type TimeEntriesPageContentProps = {
  organisationId: string;
};

type TimesheetViewMode = "daily" | "weekly" | "calendar";

const VIEW_MODE_LABELS: Record<TimesheetViewMode, string> = {
  daily: "Daily",
  weekly: "Weekly",
  calendar: "Calendar",
};

const DEFAULT_DATE_PRESET: DateRangePreset = "today";

export function TimeEntriesPageContent({
  organisationId,
}: TimeEntriesPageContentProps) {
  // A link in (e.g. from Insights → Unusual activity) only sets where the
  // page starts: whose timesheet and which day. Its day is on the
  // organisation's calendar, so it opens in the organisation's zone.
  const link = parseTimesheetLink(useSearchParams());
  const [addingTime, setAddingTime] = useState(false);
  const [showFilters, setShowFilters] = useState(false);
  // Which zone the timesheet is read in; never changes a stored entry.
  const [timezoneSource, setTimezoneSource] = useState<TimezoneSource>(
    link.date ? "organisation" : "viewer",
  );
  const [filters, setFilters] = useState<TimesheetFilters>(EMPTY_TIMESHEET_FILTERS);
  // "" means "my own timesheet" — the default for everyone, including
  // admins/managers.
  const [viewingMembershipId, setViewingMembershipId] = useState(link.membershipId);
  const [viewMode, setViewMode] = useState<TimesheetViewMode>("daily");
  const [datePreset, setDatePreset] = useState<DateRangePreset | null>(
    link.date ? null : DEFAULT_DATE_PRESET,
  );
  // Days rather than instants: a custom range means "these dates", so it
  // has to re-resolve when the viewing zone changes, exactly as a preset
  // does. Only read once a custom range has been applied — the initial
  // value just keeps it non-null.
  const [customDays, setCustomDays] = useState(() => {
    const day = link.date ?? dateKeyInZone(new Date(), detectTimezone());
    return { from: day, to: day };
  });
  const [weekOffset, setWeekOffset] = useState(0);

  const organisationQuery = useCurrentOrganisation();
  const canViewOthers = useCanViewOthers();
  const canModifyTime = organisationQuery.data?.canModifyTime ?? false;
  const membersQuery = useActiveMembers(organisationId);
  const profileQuery = useMyProfile();
  useReportTimezone(profileQuery.data?.timezone);
  const projectsEnabled = useProjectsEnabled();
  const myProjectsQuery = useMyProjects(organisationId);
  const ownLabel = profileQuery.data?.name ?? profileQuery.data?.email ?? "Me";
  const otherMembers = (membersQuery.data ?? []).filter(
    (member) => member.userId !== organisationQuery.data?.userId,
  );

  const isOwnTimesheet = viewingMembershipId === "";
  const membershipId = isOwnTimesheet ? undefined : viewingMembershipId;
  // From the browser, not their stored value: where they are right now is
  // what "my time zone" means. Null until hydration.
  const viewerZone = useViewerTimezone();
  const viewedMember = otherMembers.find(
    (member) => member.id === viewingMembershipId,
  );
  const timezoneOptions: TimezoneOption[] = [
    {
      source: "member",
      heading: "Member's time zone",
      // Your own timesheet makes the member you.
      zone: isOwnTimesheet
        ? viewerZone
        : (viewedMember?.timezone ?? null),
    },
    { source: "viewer", heading: "My time zone", zone: viewerZone },
    {
      source: "organisation",
      heading: organisationQuery.data?.name ?? "Organisation",
      zone: organisationQuery.data?.timezone ?? null,
    },
  ];
  // A member who has never signed in has no zone; falling back keeps the
  // selector's label and the times telling the same story.
  const activeSource: TimezoneSource =
    timezoneOptions.find((option) => option.source === timezoneSource)?.zone ==
    null
      ? "viewer"
      : timezoneSource;
  // UTC is only ever reached before hydration, when no entries are on screen.
  const activeZone =
    timezoneOptions.find((option) => option.source === activeSource)?.zone ??
    "UTC";

  const organisationWeekStart = useOrganisationWeekStart();
  const dailyRange = datePreset
    ? getTimesheetDateRange(
        datePreset,
        new Date(),
        activeZone,
        organisationWeekStart,
      )
    : getCustomDateRange(customDays.from, customDays.to, activeZone);
  const dailyEntriesQuery = useTimeEntries(
    organisationId,
    { membershipId, from: dailyRange.from, to: dailyRange.to },
    { enabled: viewMode === "daily" },
  );

  const now = new Date();
  const { start: weekStart, end: weekEnd } = getWeekRange(
    now,
    weekOffset,
    activeZone,
    organisationWeekStart,
  );
  const weekEntriesQuery = useTimeEntries(
    organisationId,
    { membershipId, from: weekStart, to: weekEnd },
    { enabled: viewMode === "weekly" || viewMode === "calendar" },
  );

  // Filtering happens here rather than per view, so the Daily, Weekly and
  // Calendar tabs can't disagree about what is on screen — and so the CSV
  // export carries exactly what the page shows.
  const dailyEntries = dailyEntriesQuery.data
    ? filterTimeEntries(dailyEntriesQuery.data, filters)
    : undefined;
  const weekEntries = weekEntriesQuery.data
    ? filterTimeEntries(weekEntriesQuery.data, filters)
    : undefined;

  // Built from the *unfiltered* entries, so narrowing to one project does
  // not make the others vanish from the picker.
  const projectOptions = projectFilterOptions(
    myProjectsQuery.data ?? [],
    (viewMode === "daily" ? dailyEntriesQuery.data : weekEntriesQuery.data) ?? [],
  );
  const activeFilterCount = countActiveFilters(filters);
  // One control for all three views: the chosen zone applies to every one
  // of them, so it would be odd to only be able to change it from Daily.
  const timezoneSelect = (
    <TimezoneSelect
      options={timezoneOptions}
      value={activeSource}
      onChange={setTimezoneSource}
    />
  );

  const activeEntries = viewMode === "daily" ? dailyEntries : weekEntries;
  // Named in the chosen zone, like the rows inside — otherwise a file can
  // claim a day its own contents disagree with.
  const exportDays =
    viewMode === "daily"
      ? {
          from: dateKeyInZone(dailyRange.from, activeZone),
          to: dateKeyInZone(dailyRange.to, activeZone),
        }
      : {
          from: dateKeyInZone(weekStart, activeZone),
          to: dateKeyInZone(weekEnd, activeZone),
        };
  const activeFilenameBase =
    viewMode === "daily"
      ? `timesheet-${exportDays.from}-to-${exportDays.to}`
      : `timesheet-${viewMode}-${exportDays.from}`;
  const exportTitle = `Timesheet, ${exportDays.from} to ${exportDays.to}`;

  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-2">
          <span className="flex h-8 w-8 items-center justify-center rounded-md bg-primary text-white">
            <ClockIcon size={18} aria-hidden="true" />
          </span>
          <h1 className="text-2xl font-semibold text-primary-dark">
            Timesheets
          </h1>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {/* Kept alongside the drawer's own member filter, not replaced by
              it: switching whose timesheet you are looking at is the most
              frequent move on this page, and it changes which entries are
              fetched rather than which are shown. Both bind to the same
              state, so they can never disagree. */}
          {canViewOthers && membersQuery.data && (
            <SearchableSelect
              ariaLabel="Whose timesheet to view"
              value={viewingMembershipId}
              onChange={setViewingMembershipId}
              options={memberOptions(ownLabel, otherMembers)}
              placeholder="Search members"
              noMatchesLabel="No members match"
            />
          )}
          {canModifyTime && (
            <button
              type="button"
              onClick={() => setAddingTime(true)}
              className="cursor-pointer rounded-brand-sm bg-primary px-4 py-2 text-white transition-colors duration-150 hover:bg-primary/90 border-2 border-ink font-bold"
            >
              Add time
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowFilters(true)}
            aria-expanded={showFilters}
            className="flex h-11 cursor-pointer items-center gap-2 rounded-brand-sm border-2 border-ink px-4 text-sm font-semibold text-slate-900 transition-colors duration-150 hover:border-primary hover:text-primary"
          >
            <FunnelIcon size={16} aria-hidden="true" />
            Filters
            {activeFilterCount > 0 && (
              <span className="tabular-nums">({activeFilterCount})</span>
            )}
          </button>
          <ExportButtons
            csv={entriesToCsv(activeEntries ?? [], activeZone, projectsEnabled)}
            buildPdf={() =>
              entriesToPdf(exportTitle, activeEntries ?? [], activeZone, projectsEnabled)
            }
            filenameBase={activeFilenameBase}
            disabled={(activeEntries ?? []).length === 0}
          />
        </div>
      </div>

      <nav
        role="tablist"
        aria-label="View mode"
        className="flex gap-1 border-b border-input-border"
      >
        {Object.entries(VIEW_MODE_LABELS)
          // The weekly view is a grid of Projects, so it has no rows without them.
          .filter(([value]) => projectsEnabled || value !== "weekly")
          .map(([value, label]) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={viewMode === value}
              onClick={() => setViewMode(value as TimesheetViewMode)}
              className={clsx(
                "cursor-pointer border-b-2 px-3 py-2 text-sm font-medium transition-colors duration-150",
                viewMode === value
                  ? "border-primary text-primary"
                  : "border-transparent text-slate-900 hover:text-primary-dark",
              )}
            >
              {label}
            </button>
          ))}
      </nav>

      {viewMode === "daily" && (
        <TimesheetDailyView
          organisationId={organisationId}
          zone={activeZone}
          timezoneSelect={timezoneSelect}
          isOwnTimesheet={isOwnTimesheet}
          datePreset={datePreset}
          defaultDatePreset={DEFAULT_DATE_PRESET}
          range={dailyRange}
          onDateRangeChange={(range, preset) => {
            setCustomDays({
              from: dateKeyInZone(range.from, activeZone),
              to: dateKeyInZone(range.to, activeZone),
            });
            setDatePreset(preset);
          }}
          entries={dailyEntries}
          isLoading={dailyEntriesQuery.isLoading}
          isError={dailyEntriesQuery.isError}
          errorMessage={
            dailyEntriesQuery.error instanceof Error
              ? dailyEntriesQuery.error.message
              : undefined
          }
        />
      )}

      {(viewMode === "weekly" || viewMode === "calendar") && (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-end gap-3">
            <WeekNavigator
              label="Week"
              weekOffset={weekOffset}
              onChange={setWeekOffset}
              zone={activeZone}
            />
            {timezoneSelect}
          </div>

          {weekEntriesQuery.isLoading && (
            <p className="flex items-center gap-2 text-slate-900">
              <Spinner className="text-primary-dark" />
              Loading timesheet…
            </p>
          )}

          {weekEntriesQuery.isError && (
            <ErrorMessage message="Could not load this timesheet." />
          )}

          {weekEntries && viewMode === "weekly" && (
            <TimesheetWeeklyMatrix
              entries={weekEntries}
              start={weekStart}
              zone={activeZone}
            />
          )}

          {weekEntries && viewMode === "calendar" && (
            <TimesheetCalendarGrid
              organisationId={organisationId}
              entries={weekEntries}
              zone={activeZone}
              start={weekStart}
              now={now}
            />
          )}
        </div>
      )}

      {showFilters && (
        <TimesheetFilterPanel
          filters={filters}
          onChange={setFilters}
          projectOptions={projectOptions}
          memberValue={viewingMembershipId}
          onMemberChange={setViewingMembershipId}
          ownLabel={ownLabel}
          otherMembers={otherMembers}
          canViewOthers={canViewOthers && membersQuery.data !== undefined}
          onClose={() => setShowFilters(false)}
        />
      )}

      {addingTime && (
        <TimeEntryFormModal
          organisationId={organisationId}
          zone={activeZone}
          forMembershipId={membershipId}
          // Unfiltered: an entry hidden by a filter still occupies its time.
          existingEntries={
            (viewMode === "daily"
              ? dailyEntriesQuery.data
              : weekEntriesQuery.data) ?? []
          }
          onClose={() => setAddingTime(false)}
        />
      )}
    </div>
  );
}

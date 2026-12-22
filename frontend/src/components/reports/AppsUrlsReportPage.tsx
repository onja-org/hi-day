"use client";

import { useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import { ErrorMessage } from "@/components/ErrorMessage";
import { ExportButtons } from "@/components/ExportButtons";
import { useAppsUrlsReportData } from "@/hooks/useAppsUrlsReportData";
import { useActiveMembers } from "@/hooks/useActiveMembers";
import { useCanViewOthers } from "@/hooks/useCanViewOthers";
import { useCurrentOrganisation } from "@/hooks/useCurrentOrganisation";
import { useOrganisationTeams } from "@/hooks/useOrganisationTeams";
import { useProjectsEnabled } from "@/hooks/useProjectsEnabled";
import { useProjects } from "@/hooks/useProjects";
import { useSavedReportPersist } from "@/hooks/useSavedReportPersist";
import { useTimeActivityReportControls } from "@/hooks/useTimeActivityReportControls";
import { APPS_URLS_GROUPINGS, appsUrlsColumns } from "@/lib/appsUrlsReportConfig";
import { appsUrlsLinkSettings } from "@/lib/appsUrlsLinkSettings";
import { appsUrlsRangeError } from "@/lib/appsUrlsRangeError";
import { buildAppsUrlsRows } from "@/lib/buildAppsUrlsRows";
import { buildReportTableAttachment } from "@/lib/buildReportTableAttachment";
import { collectAppsUrlsItems } from "@/lib/collectAppsUrlsItems";
import { filterAppsUrlsItems } from "@/lib/filterAppsUrlsItems";
import { listDayKeys } from "@/lib/listDayKeys";
import { reportFilenameBase } from "@/lib/reportFilenameBase";
import { reportTableToCsv } from "@/lib/reportTableToCsv";
import { formatReportRange } from "@/lib/formatReportRange";
import { reportTableToPdf } from "@/lib/reportTableToPdf";
import { sendReportFile } from "@/lib/sendReportFile";
import { dateKeyInZone } from "@/lib/timezone";
import type { AppsUrlsGrouping, AppsUrlsReportQuery } from "@/types/appsUrlsReport";
import type { SavedReport } from "@/types/savedReport";
import type { SendReportInput } from "@/types/sendReport";
import { AppsUrlsReportBody } from "./AppsUrlsReportBody";
import { ReportDateRangePicker } from "./ReportDateRangePicker";
import { ReportPageHeader } from "./ReportPageHeader";
import { ReportScopeTabs } from "./ReportScopeTabs";
import { ReportStatus } from "./ReportStatus";
import { ReportTableHeading } from "./ReportTableHeading";
import { ScheduleReportButton } from "./ScheduleReportButton";
import { ScheduleReportDialog } from "./ScheduleReportDialog";
import { SendReportButton } from "./SendReportButton";
import { TimeActivityFilter } from "./TimeActivityFilter";

type AppsUrlsReportPageProps = {
  organisationId: string;
  /** Set when a saved report is opened: restores its settings and updates it on Schedule. */
  savedReport?: SavedReport;
};

/** Saved reports store the date grouping as "day", like the other reports. */
const SAVED_GROUPINGS: Record<AppsUrlsGrouping, "day" | "project" | "member"> = {
  date: "day",
  project: "project",
  member: "member",
};

/** Reuses the Time and activity report's date and filter controls over the Activity tabs' app and website data. */
export function AppsUrlsReportPage({ organisationId, savedReport }: AppsUrlsReportPageProps) {
  const organisationQuery = useCurrentOrganisation();
  const searchParams = useSearchParams();
  // A link (a smart alert email's) can open one person on one day.
  const [linkSettings] = useState(() =>
    appsUrlsLinkSettings({ membershipId: searchParams.get("membershipId"), date: searchParams.get("date") }),
  );
  const { scope, setScope, preset, setPreset, filters, setFilters, setCustomDays, zone, range } =
    useTimeActivityReportControls(savedReport?.settings ?? linkSettings, organisationQuery.data?.timezone);
  const [grouping, setGrouping] = useState<AppsUrlsGrouping>(
    () => APPS_URLS_GROUPINGS.find((option) => SAVED_GROUPINGS[option.value] === savedReport?.settings.grouping)?.value ?? "date",
  );
  const [scheduling, setScheduling] = useState(false);
  const [search, setSearch] = useState("");
  const projectsEnabled = useProjectsEnabled();
  const projectsQuery = useProjects(organisationId, { status: "all" });
  const projects = projectsQuery.data ?? [];
  const canViewOthers = useCanViewOthers();
  const isAll = canViewOthers && scope === "all";
  // Only for the Filter's choices: the report itself is loaded for everyone in one request.
  const membersQuery = useActiveMembers(organisationId, { enabled: isAll });
  const teamsQuery = useOrganisationTeams(organisationId, { enabled: isAll });

  const fromKey = dateKeyInZone(range.from, zone);
  const toKey = dateKeyInZone(range.to, zone);
  const rangeError = appsUrlsRangeError(listDayKeys(fromKey, toKey).length);
  const reportQuery = useMemo<AppsUrlsReportQuery>(
    () => ({
      from: fromKey,
      to: toKey,
      scope: isAll ? "all" : "me",
      memberIds: isAll ? filters.memberIds : [],
      teamIds: isAll ? filters.teamIds : [],
    }),
    [fromKey, toKey, isAll, filters.memberIds, filters.teamIds],
  );
  const { items: reportItems, isLoading, error } = useAppsUrlsReportData(
    organisationId,
    reportQuery,
    !rangeError && !organisationQuery.isLoading,
  );

  const items = reportItems
    ? filterAppsUrlsItems(collectAppsUrlsItems(reportItems, projects), projectsEnabled ? filters.projectIds : [], search, projectsEnabled)
    : undefined;
  // A report saved while Projects were on may still be grouped by project.
  const activeGrouping = projectsEnabled || grouping !== "project" ? grouping : "date";
  const rows = items ? buildAppsUrlsRows(items, activeGrouping, projectsEnabled) : undefined;
  const columns = appsUrlsColumns(activeGrouping, projectsEnabled);
  const filenameBase = reportFilenameBase("apps-and-urls", range);

  function handleSend(input: SendReportInput): Promise<string | void> {
    return sendReportFile({
      organisationId,
      input,
      filenameBase,
      isEmpty: !rows || rows.length === 0,
      buildContent: (fileType, title) => buildReportTableAttachment(fileType, columns, rows ?? [], title),
    });
  }

  const persist = useSavedReportPersist(
    organisationId,
    savedReport,
    { preset, range, zone, scope: isAll ? "all" : "me", grouping: SAVED_GROUPINGS[grouping], filters },
    "apps-and-urls",
  );

  return (
    <div className="flex flex-col gap-6">
      <ReportPageHeader
        organisationId={organisationId}
        title={`Apps & URLs report${savedReport ? ` - ${savedReport.name}` : ""}`}
      />

      <ReportTableHeading organisationName={organisationQuery.data?.name} zone={zone} />

      {canViewOthers && <ReportScopeTabs value={scope} onChange={setScope} />}

      <div className="flex flex-wrap items-end justify-between gap-4">
        <ReportDateRangePicker
          id="apps-urls-date-range"
          range={range}
          preset={preset}
          zone={zone}
          setCustomDays={setCustomDays}
          setPreset={setPreset}
        />
        <div className="flex flex-wrap items-center gap-3">
          <ExportButtons
            csv={rows ? reportTableToCsv(columns, rows) : ""}
            buildPdf={() => reportTableToPdf(columns, rows ?? [], "Apps & URLs report", formatReportRange(range, zone))}
            filenameBase={filenameBase}
            disabled={!rows || rows.length === 0}
          />
          <SendReportButton
            defaultSubject={`Apps & URLs report${savedReport ? ` - ${savedReport.name}` : ""}`}
            onSend={handleSend}
          />
          <ScheduleReportButton onClick={() => setScheduling(true)} />
          <TimeActivityFilter
            filters={filters}
            onChange={setFilters}
            projectOptions={projects.map((project) => ({ id: project.id, name: project.name }))}
            memberOptions={
              isAll ? (membersQuery.data ?? []).map((member) => ({ id: member.id, name: member.name ?? member.email })) : undefined
            }
            teamOptions={isAll ? teamsQuery.data : undefined}
          />
        </div>
      </div>

      {scheduling && (
        <ScheduleReportDialog
          initialName={savedReport?.name ?? ""}
          initialSchedule={savedReport?.schedule ?? undefined}
          onPersist={persist}
          onClose={() => setScheduling(false)}
        />
      )}

      {rangeError && <ErrorMessage message={rangeError} />}
      <ReportStatus isLoading={isLoading || organisationQuery.isLoading} error={error} />
      {rows && (
        <AppsUrlsReportBody
          rows={rows}
          grouping={activeGrouping}
          onGroupingChange={setGrouping}
          search={search}
          onSearchChange={setSearch}
        />
      )}
    </div>
  );
}

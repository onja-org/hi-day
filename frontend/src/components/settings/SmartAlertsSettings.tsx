"use client";

import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { useSettingsDirty } from "@/components/SettingsDirtyProvider";
import { useActiveMembers } from "@/hooks/useActiveMembers";
import { useCurrentOrganisation } from "@/hooks/useCurrentOrganisation";
import { useOrganisationTeams } from "@/hooks/useOrganisationTeams";
import { useSaveSmartAlerts, useSmartAlerts } from "@/hooks/useSmartAlerts";
import { settingsHref } from "@/lib/settingsNavigation";
import { smartAlertsProblem } from "@/lib/smartAlertsProblem";
import type { SmartAlertSettings } from "@/types/smartAlerts";
import { ErrorMessage } from "@/components/ErrorMessage";
import { SettingsSaveBar } from "@/components/SettingsSaveBar";
import { Spinner } from "@/components/Spinner";
import { ExcludedMembersSection } from "./ExcludedMembersSection";
import { HoursAlertSection } from "./HoursAlertSection";
import { NonWorkAlertSection } from "./NonWorkAlertSection";

/** Settings → Notifications → Smart notifications: which alerts the morning
 * email carries. */
export function SmartAlertsSettings() {
  const organisationQuery = useCurrentOrganisation();
  const organisationId = organisationQuery.data ? String(organisationQuery.data.id) : "";
  const alertsQuery = useSmartAlerts(organisationId);
  const teamsQuery = useOrganisationTeams(organisationId, { enabled: organisationId !== "" });
  const membersQuery = useActiveMembers(organisationId, { enabled: organisationId !== "" });
  const saveMutation = useSaveSmartAlerts(organisationId);
  const { setDirty } = useSettingsDirty();

  // `null` is "no edits", so the stored settings show through.
  const [draft, setDraft] = useState<SmartAlertSettings | null>(null);
  const stored = alertsQuery.data?.settings;
  const current = draft ?? stored;
  const isDirty = draft !== null && JSON.stringify(draft) !== JSON.stringify(stored);

  useEffect(() => {
    setDirty(isDirty);
    return () => setDirty(false);
  }, [isDirty, setDirty]);

  if (organisationQuery.isLoading || alertsQuery.isLoading || teamsQuery.isLoading || membersQuery.isLoading) {
    return (
      <p className="flex items-center gap-2 py-8 text-slate-900">
        <Spinner className="text-primary-dark" />
        Loading settings…
      </p>
    );
  }

  if (!current || !alertsQuery.data || teamsQuery.isError || membersQuery.isError) {
    return <ErrorMessage message="Could not load these settings." />;
  }

  const teams = teamsQuery.data ?? [];
  const members = (membersQuery.data ?? []).filter((member) => member.role !== "finance");
  const problem = smartAlertsProblem(current);
  const workTimeLimitsHref = settingsHref(organisationId, "members", "work-time-limits");

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // Nothing changed, or something the server would refuse: the message
    // above the bar already says what. Saving unchanged settings would only
    // store a duplicate copy.
    if (!isDirty || problem !== null || saveMutation.isPending || !current) return;
    saveMutation.mutate(current, { onSuccess: () => setDraft(null) });
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-6">
      <div className="flex flex-col gap-1">
        <h2 className="text-lg font-semibold text-primary-dark">Smart notifications</h2>
        <p className="text-sm text-slate-900">
          Each morning, admins and team managers get one email listing the people who need a look. Changes to the
          alerts apply from the next day, or the next week for weekly checks. Leaving someone out applies straight
          away.
        </p>
      </div>

      <HoursAlertSection
        name="underHours"
        title="Worked less than expected"
        description="Someone worked well under their expected hours. Days they aren't expected to work are never flagged."
        direction="short"
        alert={current.underHours}
        teams={teams}
        hasExpectedWeeklyHours={alertsQuery.data.hasExpectedWeeklyHours}
        workTimeLimitsHref={workTimeLimitsHref}
        onChange={(underHours) => setDraft({ ...current, underHours })}
      />
      <HoursAlertSection
        name="overHours"
        title="Worked more than expected"
        description="Someone worked well over their expected hours."
        direction="over"
        alert={current.overHours}
        teams={teams}
        hasExpectedWeeklyHours={alertsQuery.data.hasExpectedWeeklyHours}
        workTimeLimitsHref={workTimeLimitsHref}
        onChange={(overHours) => setDraft({ ...current, overHours })}
      />
      <NonWorkAlertSection
        organisationId={organisationId}
        alert={current.nonWork}
        teams={teams}
        onChange={(nonWork) => setDraft({ ...current, nonWork })}
      />
      <ExcludedMembersSection
        members={members}
        excludedMembershipIds={current.excludedMembershipIds}
        onChange={(excludedMembershipIds) => setDraft({ ...current, excludedMembershipIds })}
      />

      {isDirty && problem && <p className="text-sm text-error">{problem}</p>}
      {saveMutation.isError && <ErrorMessage message={saveMutation.error.message} />}
      <SettingsSaveBar isDirty={isDirty} isPending={saveMutation.isPending} onDiscard={() => setDraft(null)} />
    </form>
  );
}

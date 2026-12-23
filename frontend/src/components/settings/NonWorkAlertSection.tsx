"use client";

import { Toggle } from "@/components/Toggle";
import type { NonWorkAlertSettings, NonWorkMode } from "@/types/smartAlerts";
import type { OrganisationTeam } from "@/types/team";
import { AlertTeamScope } from "./AlertTeamScope";
import { HoursField } from "./HoursField";
import { UnlabelledItemsNotice } from "./UnlabelledItemsNotice";

type NonWorkAlertSectionProps = {
  organisationId: string;
  alert: NonWorkAlertSettings;
  teams: OrganisationTeam[];
  onChange: (next: NonWorkAlertSettings) => void;
};

/** "Too much non-work time in a day": over some minutes, or over a share. */
export function NonWorkAlertSection({ organisationId, alert, teams, onChange }: NonWorkAlertSectionProps) {
  const setMode = (mode: NonWorkMode) => onChange({ ...alert, mode });

  return (
    <section className="flex flex-col gap-4 rounded-brand-sm border-2 border-ink bg-white p-4">
      <Toggle
        name="nonWork-enabled"
        label="Too much non-work time"
        description="Someone spent a lot of a day on apps and websites labelled non-core in Work time classification."
        checked={alert.enabled}
        onCheckedChange={(enabled) => onChange({ ...alert, enabled })}
      />
      <UnlabelledItemsNotice organisationId={organisationId} />

      {alert.enabled && (
        <div className="flex flex-col gap-4">
          <fieldset className="flex max-w-xs flex-col gap-2">
            <legend className="mb-1 text-sm font-medium text-slate-900">Flag when non-work time in a day is over</legend>
            <label className="flex cursor-pointer items-center gap-2 text-sm text-slate-900">
              <input
                type="radio"
                name="nonWork-mode"
                checked={alert.mode === "minutes"}
                onChange={() => setMode("minutes")}
                className="accent-primary"
              />
              A number of minutes
            </label>
            {alert.mode === "minutes" && (
              <HoursField
                label="Non-work minutes before flagging"
                unit="min"
                max={24 * 60}
                value={alert.minutes}
                onChange={(minutes) => onChange({ ...alert, minutes: minutes ?? 0 })}
              />
            )}
            <label className="flex cursor-pointer items-center gap-2 text-sm text-slate-900">
              <input
                type="radio"
                name="nonWork-mode"
                checked={alert.mode === "percent"}
                onChange={() => setMode("percent")}
                className="accent-primary"
              />
              A share of their tracked time
            </label>
            {alert.mode === "percent" && (
              <HoursField
                label="Share of tracked time before flagging"
                unit="%"
                max={100}
                value={alert.percent}
                onChange={(percent) => onChange({ ...alert, percent: percent ?? 0 })}
              />
            )}
          </fieldset>

          <AlertTeamScope
            name="nonWork"
            teamIds={alert.teamIds}
            teams={teams}
            onChange={(teamIds) => onChange({ ...alert, teamIds })}
          />
        </div>
      )}
    </section>
  );
}

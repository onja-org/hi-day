"use client";

import Link from "next/link";
import { Toggle } from "@/components/Toggle";
import type { AlertPeriods, HoursAlertSettings } from "@/types/smartAlerts";
import type { OrganisationTeam } from "@/types/team";
import { AlertTeamScope } from "./AlertTeamScope";
import { HoursField } from "./HoursField";

const PERIOD_OPTIONS: { value: AlertPeriods; label: string }[] = [
  { value: "daily", label: "Per day" },
  { value: "weekly", label: "Per week" },
  { value: "both", label: "Both" },
];

type HoursAlertSectionProps = {
  name: string;
  title: string;
  description: string;
  /** "short" or "over", in "only tell me if someone is more than 1 hrs short". */
  direction: "short" | "over";
  alert: HoursAlertSettings;
  teams: OrganisationTeam[];
  hasExpectedWeeklyHours: boolean;
  workTimeLimitsHref: string;
  onChange: (next: HoursAlertSettings) => void;
};

/** "Worked less than expected" or "Worked more than expected". */
export function HoursAlertSection({
  name,
  title,
  description,
  direction,
  alert,
  teams,
  hasExpectedWeeklyHours,
  workTimeLimitsHref,
  onChange,
}: HoursAlertSectionProps) {
  const checksWeeks = alert.periods !== "daily";

  return (
    <section className="flex flex-col gap-4 rounded-brand-sm border-2 border-ink bg-white p-4">
      <Toggle
        name={`${name}-enabled`}
        label={title}
        description={description}
        checked={alert.enabled}
        onCheckedChange={(enabled) => onChange({ ...alert, enabled })}
      />

      {alert.enabled && (
        <div className="flex flex-col gap-4">
          <label className="flex max-w-xs flex-col gap-1 text-sm font-medium text-slate-900">
            Check
            <select
              value={alert.periods}
              onChange={(event) => onChange({ ...alert, periods: event.target.value as AlertPeriods })}
              className="h-11 rounded-brand-sm border-2 border-ink bg-white px-3 font-normal focus:border-primary focus:ring-2 focus:ring-primary/30"
            >
              {PERIOD_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>

          {checksWeeks && !hasExpectedWeeklyHours && (
            <p className="rounded-brand-sm bg-cream px-3 py-2 text-sm text-slate-900">
              No expected weekly hours are set for the organisation, so nobody can be flagged per week.{" "}
              <Link href={workTimeLimitsHref} className="font-medium text-primary hover:underline">
                Set them in Work time limits
              </Link>
            </p>
          )}

          <div className="flex max-w-xs flex-col gap-1">
            <span className="text-sm font-medium text-slate-900">
              Only tell me if someone is more than this {direction}
            </span>
            <HoursField
              label={`Hours ${direction} before flagging`}
              unit="hrs"
              value={alert.toleranceMinutes / 60}
              onChange={(hours) => onChange({ ...alert, toleranceMinutes: Math.round((hours ?? 0) * 60) })}
            />
          </div>

          <AlertTeamScope
            name={name}
            teamIds={alert.teamIds}
            teams={teams}
            onChange={(teamIds) => onChange({ ...alert, teamIds })}
          />
        </div>
      )}
    </section>
  );
}

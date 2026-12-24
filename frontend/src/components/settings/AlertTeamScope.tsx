"use client";

import type { OrganisationTeam } from "@/types/team";

type AlertTeamScopeProps = {
  /** Distinguishes this alert's radio group from the others on the page. */
  name: string;
  teamIds: string[] | null;
  teams: OrganisationTeam[];
  onChange: (teamIds: string[] | null) => void;
};

/** Who an alert applies to: everyone, or members of chosen teams. */
export function AlertTeamScope({ name, teamIds, teams, onChange }: AlertTeamScopeProps) {
  const toggleTeam = (teamId: string) => {
    const current = teamIds ?? [];
    onChange(current.includes(teamId) ? current.filter((id) => id !== teamId) : [...current, teamId]);
  };

  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-1 text-sm font-medium text-slate-900">Applies to</legend>
      <label className="flex cursor-pointer items-center gap-2 text-sm text-slate-900">
        <input
          type="radio"
          name={`${name}-scope`}
          checked={teamIds === null}
          onChange={() => onChange(null)}
          className="accent-primary"
        />
        Everyone
      </label>
      <label className="flex cursor-pointer items-center gap-2 text-sm text-slate-900">
        <input
          type="radio"
          name={`${name}-scope`}
          checked={teamIds !== null}
          onChange={() => onChange(teamIds ?? [])}
          disabled={teams.length === 0}
          className="accent-primary"
        />
        Only these teams
        {teams.length === 0 && <span className="text-slate-900/60">(no teams yet)</span>}
      </label>
      {teamIds !== null && (
        <ul className="ml-6 flex flex-col gap-1">
          {teams.map((team) => (
            <li key={team.id}>
              <label className="flex cursor-pointer items-center gap-2 text-sm text-slate-900">
                <input
                  type="checkbox"
                  checked={teamIds.includes(team.id)}
                  onChange={() => toggleTeam(team.id)}
                  className="accent-primary"
                />
                {team.name}
              </label>
            </li>
          ))}
        </ul>
      )}
    </fieldset>
  );
}

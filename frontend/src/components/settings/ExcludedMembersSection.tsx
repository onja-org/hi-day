"use client";

import { useState } from "react";
import { SearchInput } from "@/components/SearchInput";
import { ReportsTableFooter } from "@/components/reports/ReportsTableFooter";
import { filterAlertMembers } from "@/lib/filterAlertMembers";
import { paginateRows } from "@/lib/paginateRows";
import type { ActiveMemberListItem } from "@/types/membership";
import { AlertMemberRow } from "./AlertMemberRow";

type ExcludedMembersSectionProps = {
  members: ActiveMemberListItem[];
  excludedMembershipIds: string[];
  onChange: (excludedMembershipIds: string[]) => void;
};

/**
 * People no alert ever flags, even when their team is included. Laid out
 * like the other Settings pages' "Individual settings" table, but saved
 * with the rest of the page rather than row by row.
 */
export function ExcludedMembersSection({ members, excludedMembershipIds, onChange }: ExcludedMembersSectionProps) {
  const [search, setSearch] = useState("");
  const [onlyLeftOut, setOnlyLeftOut] = useState(false);
  const [perPage, setPerPage] = useState(25);
  const [requestedPage, setRequestedPage] = useState(1);
  const rows = filterAlertMembers(members, excludedMembershipIds, { search, onlyLeftOut });
  const pageCount = Math.max(1, Math.ceil(rows.length / perPage));
  // Clamp, so switching someone back to Included under "Show only left
  // out" on the last page falls back a page instead of showing nothing.
  const page = Math.min(requestedPage, pageCount);
  const pageRows = paginateRows(rows, page, perPage);

  const setLeftOut = (membershipId: string, leftOut: boolean) =>
    onChange(
      leftOut
        ? [...excludedMembershipIds.filter((id) => id !== membershipId), membershipId]
        : excludedMembershipIds.filter((id) => id !== membershipId),
    );

  return (
    <section className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex flex-col gap-0.5">
          <h3 className="text-base font-semibold text-primary-dark">Leave these people out</h3>
          <p className="text-sm text-slate-900/60">
            They are never flagged by any alert, even when their team is included. This applies straight away.
          </p>
        </div>
        <SearchInput
          value={search}
          onChange={(value) => {
            setSearch(value);
            setRequestedPage(1);
          }}
          placeholder="Search members"
        />
      </div>

      <div className="flex flex-wrap items-center gap-4 text-sm text-slate-900">
        <span>{excludedMembershipIds.length} left out</span>
        <label className="flex cursor-pointer items-center gap-2">
          <input
            type="checkbox"
            checked={onlyLeftOut}
            onChange={(event) => {
              setOnlyLeftOut(event.target.checked);
              setRequestedPage(1);
            }}
            className="accent-primary"
          />
          Show only left out
        </label>
      </div>

      <div className="overflow-x-auto rounded-brand-sm border-2 border-ink bg-white">
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b-2 border-input-border bg-cream/40 text-xs tracking-wider text-slate-900/60 uppercase">
              <th scope="col" className="px-4 py-3 font-semibold">
                Name
              </th>
              <th scope="col" className="px-4 py-3 font-semibold">
                Alerts
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-input-border">
            {rows.length === 0 && (
              <tr>
                <td colSpan={2} className="px-4 py-6 text-sm text-slate-900/60">
                  {members.length === 0 && "No members to show."}
                  {members.length > 0 && onlyLeftOut && !search && "Nobody is left out."}
                  {members.length > 0 && (search || !onlyLeftOut) && "No members match that search."}
                </td>
              </tr>
            )}
            {pageRows.map((member) => (
              <AlertMemberRow
                key={member.id}
                member={member}
                isLeftOut={excludedMembershipIds.includes(member.id)}
                onChange={(leftOut) => setLeftOut(member.id, leftOut)}
              />
            ))}
          </tbody>
        </table>
      </div>

      {rows.length > 0 && (
        <ReportsTableFooter
          totalRows={rows.length}
          perPage={perPage}
          onPerPageChange={(value) => {
            setPerPage(value);
            setRequestedPage(1);
          }}
          page={page}
          pageCount={pageCount}
          onPageChange={setRequestedPage}
          showPrevNext
          condensePages={members.length > 200}
        />
      )}
    </section>
  );
}

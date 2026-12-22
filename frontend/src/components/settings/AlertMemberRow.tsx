"use client";

import { SegmentedControl } from "@/components/SegmentedControl";
import { getInitials } from "@/lib/getInitials";
import type { ActiveMemberListItem } from "@/types/membership";

type AlertChoice = "included" | "left-out";

const OPTIONS: { key: AlertChoice; label: string }[] = [
  { key: "included", label: "Included" },
  { key: "left-out", label: "Left out" },
];

type AlertMemberRowProps = {
  member: ActiveMemberListItem;
  isLeftOut: boolean;
  onChange: (leftOut: boolean) => void;
};

/** One row of "Leave these people out", laid out like `MemberOverrideRow`. */
export function AlertMemberRow({ member, isLeftOut, onChange }: AlertMemberRowProps) {
  const who = member.name ?? member.email;

  return (
    <tr>
      <td className="px-4 py-3">
        <div className="flex min-w-0 items-center gap-3">
          <span
            aria-hidden="true"
            className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary text-xs font-semibold text-white"
          >
            {getInitials(member.name, member.email)}
          </span>
          <span className="flex min-w-0 flex-col">
            <span className="truncate font-medium text-primary">{who}</span>
            {member.name && <span className="truncate text-xs text-slate-900/70">{member.email}</span>}
          </span>
        </div>
      </td>
      <td className="px-4 py-3">
        <SegmentedControl
          label={`Alerts for ${who}`}
          options={OPTIONS}
          value={isLeftOut ? "left-out" : "included"}
          onChange={(next) => onChange(next === "left-out")}
        />
      </td>
    </tr>
  );
}

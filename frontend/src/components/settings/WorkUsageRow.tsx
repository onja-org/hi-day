import { SelectField } from "@/components/ui/form/SelectField";
import { formatElapsed } from "@/lib/formatElapsed";
import { isNewWorkItem } from "@/lib/isNewWorkItem";
import type { WorkLabelChoice, WorkUsageItem } from "@/types/workClassification";

type WorkUsageRowProps = {
  item: WorkUsageItem;
  now: Date;
  onLabel: (label: WorkLabelChoice) => void;
};

/** One app or site: its name, how much tracked time it had, and its label. */
export function WorkUsageRow({ item, now, onLabel }: WorkUsageRowProps) {
  return (
    <li
      data-work-item={`${item.kind}:${item.name}`}
      className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
    >
      <div className="flex min-w-0 flex-col">
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate font-medium text-slate-900" title={item.name}>
            {item.name}
          </span>
          {isNewWorkItem(item.firstSeenAt, now) && (
            <span
              title="First seen in the last 7 days"
              className="shrink-0 rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary"
            >
              New
            </span>
          )}
        </span>
        <span className="text-xs text-slate-900/60">
          {item.kind === "app" ? "App" : "Website"} ·{" "}
          <span className="font-data tabular-nums">{formatElapsed(item.secondsSpent * 1000)}</span>
        </span>
      </div>
      <SelectField
        label={`Label for ${item.name}`}
        hideLabel
        compact
        className="sm:w-44 sm:shrink-0"
        value={item.label}
        onChange={(event) => onLabel(event.target.value as WorkLabelChoice)}
      >
        <option value="core">Core</option>
        <option value="non_core">Non-core</option>
        <option value="unclassified">Unclassified</option>
      </SelectField>
    </li>
  );
}

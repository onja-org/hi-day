"use client";

import Link from "next/link";
import { useWorkUsage } from "@/hooks/useWorkUsage";
import { UNLABELLED_QUERY } from "@/lib/nextFocusAfterLabel";
import { settingsHref } from "@/lib/settingsNavigation";

type UnlabelledItemsNoticeProps = { organisationId: string };

/**
 * How many apps and websites used lately still have no label — the non-work
 * alert can't flag what nobody labelled — with a link straight to them.
 */
export function UnlabelledItemsNotice({ organisationId }: UnlabelledItemsNoticeProps) {
  const usageQuery = useWorkUsage(organisationId);
  if (!usageQuery.isSuccess) return null;

  const count = usageQuery.data.filter((item) => item.label === "unclassified").length;
  if (count === 0) {
    return (
      <p className="text-sm text-slate-900/70">Every app and website used in the last 30 days has a label.</p>
    );
  }

  const href = `${settingsHref(organisationId, "tracking", "work-time-classification")}?${UNLABELLED_QUERY.key}=${UNLABELLED_QUERY.value}`;
  return (
    <p className="rounded-brand-sm bg-cream px-3 py-2 text-sm text-slate-900">
      <span className="font-semibold">
        {count} {count === 1 ? "app or website still needs" : "apps and websites still need"} a label.
      </span>{" "}
      Only labelled ones can be flagged as non-work.{" "}
      <Link href={href} className="font-medium text-primary hover:underline">
        Label them
      </Link>
    </p>
  );
}

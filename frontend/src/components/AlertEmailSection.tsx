"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  ALERT_EMAIL_PREFERENCE_QUERY_KEY,
  useAlertEmailPreference,
} from "@/hooks/useAlertEmailPreference";
import { useCurrentOrganisation } from "@/hooks/useCurrentOrganisation";
import { updateAlertEmailPreference } from "@/lib/updateAlertEmailPreference";
import type { AlertEmailPreference } from "@/types/alertEmail";
import { ErrorMessage } from "./ErrorMessage";
import { Spinner } from "./Spinner";
import { Switch } from "./Switch";

/** Your own morning smart alert email, for admins and team managers only —
 * separate from summary emails, so switching one never changes the other. */
export function AlertEmailSection() {
  const organisationQuery = useCurrentOrganisation();
  const organisation = organisationQuery.data;
  const organisationId = organisation ? String(organisation.id) : undefined;
  const preferenceQuery = useAlertEmailPreference(organisationId);
  const queryClient = useQueryClient();

  const mutation = useMutation({
    mutationFn: (enabled: boolean) => updateAlertEmailPreference(organisationId!, enabled),
    meta: { inlineErrors: true },
    onSuccess: (result) => {
      if (!result.ok) return;
      queryClient.setQueryData<AlertEmailPreference>(
        ALERT_EMAIL_PREFERENCE_QUERY_KEY(organisationId!),
        result.preference,
      );
    },
  });

  const preference = preferenceQuery.data;
  // Members and finance are never sent it: nothing to show them.
  if (preferenceQuery.isSuccess && !preference?.available) return null;

  const saveError = mutation.data && !mutation.data.ok ? mutation.data.message : null;

  return (
    <section className="flex flex-col gap-3 rounded-lg border border-input-border p-4">
      <header className="flex flex-col gap-1">
        <h2 className="font-medium text-primary-dark">Smart alert email</h2>
        <p className="text-sm text-slate-900/70">
          One email each morning listing people who worked much less or more than expected, or spent a lot of
          time on non-work apps and sites{organisation ? ` at ${organisation.name}` : ""}. Not sent when nobody
          was flagged.
        </p>
      </header>

      {preferenceQuery.isLoading && (
        <p className="flex items-center gap-2 text-sm text-slate-900">
          <Spinner className="text-primary-dark" />
          Loading…
        </p>
      )}
      {preferenceQuery.isError && <ErrorMessage message="Could not load your alert email setting." />}
      {saveError && <ErrorMessage message={saveError} />}

      {preference && (
        <div className="flex items-center justify-between gap-4 py-2">
          <span className="text-sm text-slate-900">Morning alert email</span>
          <Switch
            label="Morning alert email"
            checked={preference.enabled}
            disabled={mutation.isPending}
            onCheckedChange={(enabled) => mutation.mutate(enabled)}
          />
        </div>
      )}
    </section>
  );
}

"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  CURRENT_ORGANISATION_QUERY_KEY,
  useCurrentOrganisation,
} from "@/hooks/useCurrentOrganisation";
import { updateOrganisation } from "@/lib/updateOrganisation";
import { ErrorMessage } from "@/components/ErrorMessage";
import { Spinner } from "@/components/Spinner";
import { Toggle } from "@/components/Toggle";

/**
 * Whether phones record where they are when a timer starts and stops. Off
 * by default: it changes what hiday collects about people, so turning it
 * on is an admin's deliberate choice, recorded in the audit log.
 */
export function LocationTrackingPanel() {
  const organisationQuery = useCurrentOrganisation();
  const organisation = organisationQuery.data;
  const queryClient = useQueryClient();

  const mutation = useMutation({
    mutationFn: (next: boolean) =>
      updateOrganisation(organisation!.id, { locationTracking: next }),
    onSuccess: (result) => {
      if (!result.ok) return;
      queryClient.setQueryData(
        CURRENT_ORGANISATION_QUERY_KEY,
        result.organisation,
      );
    },
  });

  if (organisationQuery.isLoading) {
    return (
      <p className="flex items-center gap-2 py-8 text-slate-900">
        <Spinner className="text-primary-dark" />
        Loading…
      </p>
    );
  }

  if (!organisation) {
    return (
      <ErrorMessage
        message={
          organisationQuery.error instanceof Error
            ? organisationQuery.error.message
            : "Could not load these settings."
        }
      />
    );
  }

  const error = mutation.data && !mutation.data.ok ? mutation.data.message : null;

  return (
    <section className="flex flex-col gap-6">
      <header className="flex flex-col gap-1">
        <h3 className="text-xs font-semibold tracking-wider text-slate-900/60 uppercase">
          Phone location
        </h3>
        <p className="text-sm text-slate-900">
          The hiday phone app records where the phone is at the moment a
          timer is started and stopped — never in between, and never when no
          timer is being started or stopped. Admins see everyone&apos;s, a
          manager sees their team&apos;s, and everyone sees their own, on the
          timesheet.
        </p>
      </header>

      {error && <ErrorMessage message={error} />}

      <div className="rounded-brand-sm border-2 border-ink bg-white p-5">
        <Toggle
          name="locationTracking"
          label="Record location at start and stop"
          description="The phone app shows a notice saying so, and asks for permission before using the phone's location."
          checked={organisation.locationTracking ?? false}
          onCheckedChange={(next) => mutation.mutate(next)}
        />
      </div>

      <p className="text-sm text-slate-900/60">
        If your organisation publishes a disclosure notice, update it to
        mention location before turning this on.
      </p>
    </section>
  );
}

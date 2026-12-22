"use client";

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCurrentOrganisation } from "@/hooks/useCurrentOrganisation";
import { JOB_SITES_QUERY_KEY, useJobSites } from "@/hooks/useJobSites";
import { deleteJobSite } from "@/lib/deleteJobSite";
import { saveJobSite } from "@/lib/saveJobSite";
import { ErrorMessage } from "@/components/ErrorMessage";
import { Spinner } from "@/components/Spinner";
import type { JobSiteInput } from "@/types/jobSite";
import { JobSiteForm } from "./JobSiteForm";
import { JobSiteRow } from "./JobSiteRow";

/** The organisation's Job sites: where phones remind people to start and
 * stop, and the names stamped onto entries tracked there. */
export function JobSitesPanel() {
  const organisationQuery = useCurrentOrganisation();
  const organisationId = organisationQuery.data
    ? String(organisationQuery.data.id)
    : "";
  const sitesQuery = useJobSites(organisationId);
  const queryClient = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const saveMutation = useMutation({
    mutationFn: ({ input, siteId }: { input: JobSiteInput; siteId?: string }) =>
      saveJobSite(organisationId, input, siteId),
    onSuccess: (result) => {
      if (!result.ok) {
        setError(result.message);
        return;
      }
      setError(null);
      setAdding(false);
      queryClient.invalidateQueries({
        queryKey: JOB_SITES_QUERY_KEY(organisationId),
      });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (siteId: string) => deleteJobSite(organisationId, siteId),
    onSuccess: (result) => {
      if (!result.ok) {
        setError(result.message);
        return;
      }
      queryClient.invalidateQueries({
        queryKey: JOB_SITES_QUERY_KEY(organisationId),
      });
    },
  });

  if (sitesQuery.isLoading) {
    return (
      <p className="flex items-center gap-2 py-8 text-slate-900">
        <Spinner className="text-primary-dark" />
        Loading…
      </p>
    );
  }

  if (sitesQuery.isError) {
    return (
      <ErrorMessage
        message={
          sitesQuery.error instanceof Error
            ? sitesQuery.error.message
            : "Could not load the job sites."
        }
      />
    );
  }

  const sites = sitesQuery.data ?? [];

  return (
    <section className="flex flex-col gap-6">
      <header className="flex flex-col gap-1">
        <h3 className="text-xs font-semibold tracking-wider text-slate-900/60 uppercase">
          Job sites
        </h3>
        <p className="text-sm text-slate-900">
          Places your people work at. A phone reminds its owner to start the
          timer on arriving at one, and to stop it on leaving with the timer
          still running — it never starts or stops a timer by itself. A start
          or stop made inside a site is labelled with its name.
        </p>
      </header>

      {error && <ErrorMessage message={error} />}

      <ul className="flex flex-col divide-y-2 divide-input-border rounded-brand-sm border-2 border-ink bg-white">
        {sites.length === 0 && !adding && (
          <li className="px-4 py-6 text-sm text-slate-900/60">
            No job sites yet.
          </li>
        )}
        {sites.map((site) => (
          <JobSiteRow
            key={site.id}
            site={site}
            isSaving={
              saveMutation.isPending &&
              saveMutation.variables?.siteId === site.id
            }
            onSave={(input) => saveMutation.mutate({ input, siteId: site.id })}
            onDelete={() => deleteMutation.mutate(site.id)}
          />
        ))}
        {adding && (
          <li className="px-4 py-4">
            <JobSiteForm
              submitLabel="Add job site"
              isSaving={saveMutation.isPending}
              onSubmit={(input) => saveMutation.mutate({ input })}
              onCancel={() => setAdding(false)}
            />
          </li>
        )}
      </ul>

      {!adding && (
        <button
          type="button"
          onClick={() => {
            setError(null);
            setAdding(true);
          }}
          className="flex h-11 w-fit cursor-pointer items-center justify-center gap-2 rounded-brand-sm border-2 border-ink bg-primary px-4 font-bold text-white transition-colors duration-150 hover:bg-primary/90"
        >
          Add job site
        </button>
      )}
    </section>
  );
}

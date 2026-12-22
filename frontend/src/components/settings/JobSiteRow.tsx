"use client";

import { useState } from "react";
import { PencilSimple, Trash } from "@phosphor-icons/react";
import { formatCoordinates } from "@/lib/formatCoordinates";
import { mapLinkFor } from "@/lib/mapLinkFor";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { Spinner } from "@/components/Spinner";
import type { JobSite, JobSiteInput } from "@/types/jobSite";
import { JobSiteForm } from "./JobSiteForm";

type JobSiteRowProps = {
  site: JobSite;
  isSaving: boolean;
  onSave: (input: JobSiteInput) => void;
  onDelete: () => void;
};

/** One Job site, read-only until the pencil opens it in the form. */
export function JobSiteRow({ site, isSaving, onSave, onDelete }: JobSiteRowProps) {
  const [editing, setEditing] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  if (editing) {
    return (
      <li className="px-4 py-4">
        <JobSiteForm
          initial={site}
          submitLabel="Save job site"
          isSaving={isSaving}
          onSubmit={(input) => {
            setEditing(false);
            onSave(input);
          }}
          onCancel={() => setEditing(false)}
        />
      </li>
    );
  }

  return (
    <li className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-semibold text-slate-900">{site.name}</span>
        <span className="text-xs text-slate-900/60">
          <a
            href={mapLinkFor(site)}
            target="_blank"
            rel="noreferrer"
            className="text-primary underline-offset-2 hover:underline"
          >
            {formatCoordinates(site)}
          </a>{" "}
          · within {site.radiusMeters} m
        </span>
      </span>

      <span className="flex items-center gap-1">
        {isSaving && <Spinner className="text-primary-dark" />}
        <button
          type="button"
          aria-label={`Edit ${site.name}`}
          onClick={() => setEditing(true)}
          className="cursor-pointer rounded-brand-sm p-1.5 text-slate-900/60 hover:bg-cream hover:text-primary-dark"
        >
          <PencilSimple size={18} aria-hidden="true" />
        </button>
        <button
          type="button"
          aria-label={`Delete ${site.name}`}
          onClick={() => setConfirmingDelete(true)}
          className="cursor-pointer rounded-brand-sm p-1.5 text-slate-900/60 hover:bg-cream hover:text-error"
        >
          <Trash size={18} aria-hidden="true" />
        </button>
      </span>
      {confirmingDelete && (
        <ConfirmDialog
          title="Delete this job site?"
          message={`Phones will stop reminding people at "${site.name}". Entries already labelled with it keep the name.`}
          confirmLabel="Delete job site"
          isDangerous
          onConfirm={() => {
            setConfirmingDelete(false);
            onDelete();
          }}
          onClose={() => setConfirmingDelete(false)}
        />
      )}
    </li>
  );
}

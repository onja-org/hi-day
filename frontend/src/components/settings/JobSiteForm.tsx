"use client";

import { useState } from "react";
import type { FormEvent } from "react";
import { Crosshair } from "@phosphor-icons/react";
import { formatCoordinates } from "@/lib/formatCoordinates";
import {
  JOB_SITE_MAX_RADIUS_METERS,
  JOB_SITE_MIN_RADIUS_METERS,
  jobSiteInputFrom,
} from "@/lib/jobSiteInputFrom";
import { ErrorMessage } from "@/components/ErrorMessage";
import { Spinner } from "@/components/Spinner";
import type { JobSite, JobSiteInput } from "@/types/jobSite";

type JobSiteFormProps = {
  initial?: JobSite;
  submitLabel: string;
  isSaving: boolean;
  onSubmit: (input: JobSiteInput) => void;
  onCancel: () => void;
};

/** Name, position and radius of one Job site. The position is pasted from
 * a map app, or taken from this browser when the admin is standing there. */
export function JobSiteForm({
  initial,
  submitLabel,
  isSaving,
  onSubmit,
  onCancel,
}: JobSiteFormProps) {
  const [name, setName] = useState(initial?.name ?? "");
  const [position, setPosition] = useState(
    initial ? formatCoordinates(initial) : "",
  );
  const [radius, setRadius] = useState(String(initial?.radiusMeters ?? 150));
  const [error, setError] = useState<string | null>(null);
  const [locating, setLocating] = useState(false);

  function fillFromBrowser() {
    if (!navigator.geolocation) {
      setError("This browser can't share its location.");
      return;
    }
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (fix) => {
        setLocating(false);
        setError(null);
        setPosition(formatCoordinates(fix.coords));
      },
      () => {
        setLocating(false);
        setError("Couldn't get this browser's location. Paste it from a map instead.");
      },
      { enableHighAccuracy: true, timeout: 15000 },
    );
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const result = jobSiteInputFrom({ name, position, radius });
    if (!result.ok) {
      setError(result.message);
      return;
    }
    setError(null);
    onSubmit(result.input);
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-4">
      {error && <ErrorMessage message={error} />}
      <label className="flex flex-col gap-1.5">
        <span className="text-sm font-medium text-slate-900">Name</span>
        <input
          type="text"
          value={name}
          maxLength={100}
          onChange={(event) => setName(event.target.value)}
          placeholder="e.g. Antananarivo office"
          className="w-full rounded-brand-sm border-2 border-ink bg-white px-3 py-2 text-slate-900 focus:border-primary focus:ring-2 focus:ring-primary/30 focus:outline-none"
        />
      </label>
      <div className="flex flex-col gap-1.5">
        <label htmlFor="job-site-position" className="text-sm font-medium text-slate-900">
          Position (latitude, longitude)
        </label>
        <div className="flex flex-wrap gap-2">
          <input
            id="job-site-position"
            type="text"
            value={position}
            onChange={(event) => setPosition(event.target.value)}
            placeholder="-18.91368, 47.53613"
            className="min-w-0 flex-1 rounded-brand-sm border-2 border-ink bg-white px-3 py-2 text-slate-900 focus:border-primary focus:ring-2 focus:ring-primary/30 focus:outline-none"
          />
          <button
            type="button"
            onClick={fillFromBrowser}
            disabled={locating}
            className="flex h-11 cursor-pointer items-center gap-2 rounded-brand-sm border-2 border-ink px-3 font-semibold text-slate-900 hover:bg-cream disabled:cursor-not-allowed disabled:opacity-50"
          >
            {locating ? <Spinner className="text-primary-dark" /> : <Crosshair size={18} aria-hidden="true" />}
            Use my location
          </button>
        </div>
        <span className="text-xs text-slate-900/60">
          In Google Maps, right-click the spot and click the numbers to copy them.
        </span>
      </div>
      <label className="flex w-40 flex-col gap-1.5">
        <span className="text-sm font-medium text-slate-900">Radius (metres)</span>
        <input
          type="number"
          inputMode="numeric"
          min={JOB_SITE_MIN_RADIUS_METERS}
          max={JOB_SITE_MAX_RADIUS_METERS}
          step={1}
          value={radius}
          onChange={(event) => setRadius(event.target.value)}
          className="w-full rounded-brand-sm border-2 border-ink bg-white px-3 py-2 text-slate-900 focus:border-primary focus:ring-2 focus:ring-primary/30 focus:outline-none"
        />
      </label>
      <div className="flex flex-wrap gap-2">
        <button
          type="submit"
          disabled={isSaving}
          className="flex h-11 cursor-pointer items-center justify-center gap-2 rounded-brand-sm border-2 border-ink bg-primary px-4 font-bold text-white transition-colors duration-150 hover:bg-primary/90 disabled:cursor-not-allowed disabled:bg-primary/50"
        >
          {isSaving && <Spinner />}
          {submitLabel}
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="h-11 cursor-pointer rounded-brand-sm border-2 border-ink px-4 font-semibold text-slate-900 hover:bg-cream"
        >
          Cancel
        </button>
      </div>
    </form>
  );
}

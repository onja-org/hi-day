import type { JobSiteInput } from "@/types/jobSite";
import { parseCoordinates } from "./parseCoordinates";

/** Mirror the backend's limits, so the form says what's wrong before the
 * server has to. */
export const JOB_SITE_MIN_RADIUS_METERS = 50;
export const JOB_SITE_MAX_RADIUS_METERS = 5000;

export type JobSiteDraft = {
  name: string;
  position: string;
  radius: string;
};

/** Turns what was typed into a Job site, or says what to fix. */
export function jobSiteInputFrom(
  draft: JobSiteDraft,
): { ok: true; input: JobSiteInput } | { ok: false; message: string } {
  const name = draft.name.trim();
  if (name === "") {
    return { ok: false, message: "Give the job site a name." };
  }
  const position = parseCoordinates(draft.position);
  if (!position) {
    return {
      ok: false,
      message:
        "Enter the position as latitude, longitude — for example -18.91, 47.52.",
    };
  }
  const radiusMeters = Number(draft.radius);
  if (
    !Number.isInteger(radiusMeters) ||
    radiusMeters < JOB_SITE_MIN_RADIUS_METERS ||
    radiusMeters > JOB_SITE_MAX_RADIUS_METERS
  ) {
    return {
      ok: false,
      message: `The radius must be a whole number of metres from ${JOB_SITE_MIN_RADIUS_METERS} to ${JOB_SITE_MAX_RADIUS_METERS}.`,
    };
  }
  return { ok: true, input: { name, ...position, radiusMeters } };
}

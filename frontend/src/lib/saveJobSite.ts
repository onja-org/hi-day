import { API_URL } from "./apiUrl";
import { GENERIC_ERROR_MESSAGE, parseApiErrorMessage } from "./parseApiError";
import type { JobSiteInput, SaveJobSiteResult } from "@/types/jobSite";

/** Adds a Job site, or replaces one when `siteId` is given. Admin-only. */
export async function saveJobSite(
  organisationId: string,
  input: JobSiteInput,
  siteId?: string,
): Promise<SaveJobSiteResult> {
  const base = `${API_URL}/organisations/${organisationId}/job-sites`;
  let response: Response;
  try {
    response = await fetch(siteId ? `${base}/${siteId}` : base, {
      method: siteId ? "PUT" : "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
  } catch {
    return { ok: false, message: GENERIC_ERROR_MESSAGE };
  }

  if (response.ok) {
    const body = await response.json();
    return { ok: true, ...body };
  }

  return { ok: false, message: await parseApiErrorMessage(response) };
}

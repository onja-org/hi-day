import { API_URL } from "./apiUrl";
import { GENERIC_ERROR_MESSAGE, parseApiErrorMessage } from "./parseApiError";
import type { GetJobSitesResult } from "@/types/jobSite";

/** The organisation's Job sites, alphabetical. */
export async function getJobSites(
  organisationId: string,
): Promise<GetJobSitesResult> {
  let response: Response;
  try {
    response = await fetch(
      `${API_URL}/organisations/${organisationId}/job-sites`,
      { credentials: "include" },
    );
  } catch {
    return { ok: false, message: GENERIC_ERROR_MESSAGE };
  }

  if (response.ok) {
    return { ok: true, jobSites: await response.json() };
  }

  return { ok: false, message: await parseApiErrorMessage(response) };
}

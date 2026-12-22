import { API_URL } from "./apiUrl";
import { GENERIC_ERROR_MESSAGE, parseApiErrorMessage } from "./parseApiError";
import type { DeleteJobSiteResult } from "@/types/jobSite";

/** Removes a Job site. Admin-only. Past entries keep the name they were
 * stamped with. */
export async function deleteJobSite(
  organisationId: string,
  siteId: string,
): Promise<DeleteJobSiteResult> {
  let response: Response;
  try {
    response = await fetch(
      `${API_URL}/organisations/${organisationId}/job-sites/${siteId}`,
      { method: "DELETE", credentials: "include" },
    );
  } catch {
    return { ok: false, message: GENERIC_ERROR_MESSAGE };
  }

  if (response.ok) {
    const body = await response.json();
    return { ok: true, ...body };
  }

  return { ok: false, message: await parseApiErrorMessage(response) };
}

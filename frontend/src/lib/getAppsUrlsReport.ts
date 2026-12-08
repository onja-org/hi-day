import { API_URL } from "./apiUrl";
import type { AppsUrlsReportQuery, GetAppsUrlsReportResult } from "@/types/appsUrlsReport";

const GENERIC_ERROR_MESSAGE = "Something went wrong. Please try again.";

/** The Apps & URLs report for the whole range and everyone asked for, in one request. */
export async function getAppsUrlsReport(
  organisationId: string,
  query: AppsUrlsReportQuery,
): Promise<GetAppsUrlsReportResult> {
  const params = new URLSearchParams({ from: query.from, to: query.to, scope: query.scope });
  for (const id of query.memberIds) params.append("memberIds", id);
  for (const id of query.teamIds) params.append("teamIds", id);

  let response: Response;
  try {
    response = await fetch(`${API_URL}/organisations/${organisationId}/reports/apps-urls?${params.toString()}`, {
      method: "GET",
      credentials: "include",
    });
  } catch {
    return { ok: false, message: GENERIC_ERROR_MESSAGE };
  }

  if (response.ok) {
    const items = await response.json();
    return { ok: true, items };
  }

  const data = (await response.json().catch(() => null)) as {
    message?: string[] | string;
  } | null;
  const message = Array.isArray(data?.message) ? data.message[0] : data?.message;
  return { ok: false, message: message ?? GENERIC_ERROR_MESSAGE };
}

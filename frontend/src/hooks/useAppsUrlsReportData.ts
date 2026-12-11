import { useQuery } from "@tanstack/react-query";
import { getAppsUrlsReport } from "@/lib/getAppsUrlsReport";
import type { AppsUrlsReportQuery } from "@/types/appsUrlsReport";

export const APPS_URLS_REPORT_QUERY_KEY = (organisationId: string, query: AppsUrlsReportQuery) => [
  "reports",
  "apps-urls",
  organisationId,
  query,
];

/**
 * The Apps & URLs report's app and website time for the whole range and
 * everyone asked for, in one request, so neither the team's size nor the
 * range's length multiplies the requests.
 */
export function useAppsUrlsReportData(organisationId: string, query: AppsUrlsReportQuery, enabled: boolean) {
  const result = useQuery({
    queryKey: APPS_URLS_REPORT_QUERY_KEY(organisationId, query),
    queryFn: async () => {
      const response = await getAppsUrlsReport(organisationId, query);
      if (!response.ok) throw new Error(response.message);
      return response.items;
    },
    enabled,
  });

  return { items: result.data, isLoading: result.isLoading, error: result.error };
}

import { useQuery } from "@tanstack/react-query";
import { getJobSites } from "@/lib/getJobSites";

export const JOB_SITES_QUERY_KEY = (organisationId: string) => [
  "job-sites",
  organisationId,
];

/** The organisation's Job sites, for the Location settings editor. */
export function useJobSites(organisationId: string) {
  return useQuery({
    queryKey: JOB_SITES_QUERY_KEY(organisationId),
    queryFn: async () => {
      const result = await getJobSites(organisationId);
      if (!result.ok) {
        throw new Error(result.message);
      }
      return result.jobSites;
    },
    enabled: organisationId !== "",
  });
}

import { useQuery } from "@tanstack/react-query";
import { getAlertEmailPreference } from "@/lib/getAlertEmailPreference";

export const ALERT_EMAIL_PREFERENCE_QUERY_KEY = (organisationId: string) => [
  "alert-email-preference",
  organisationId,
];

/** Your own morning smart alert email in the given organisation. */
export function useAlertEmailPreference(organisationId: string | undefined) {
  return useQuery({
    queryKey: ALERT_EMAIL_PREFERENCE_QUERY_KEY(organisationId ?? ""),
    enabled: Boolean(organisationId),
    queryFn: async () => {
      const result = await getAlertEmailPreference(organisationId!);
      if (!result.ok) {
        throw new Error(result.message);
      }
      return result.preference;
    },
  });
}

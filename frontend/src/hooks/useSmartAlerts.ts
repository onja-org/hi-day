"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getSmartAlerts } from "@/lib/getSmartAlerts";
import { saveSmartAlerts } from "@/lib/saveSmartAlerts";
import type { SmartAlertSettings } from "@/types/smartAlerts";

export const SMART_ALERTS_QUERY_KEY = (organisationId: string) => ["smart-alerts", organisationId];

/** The organisation's smart alert settings. Admin-only. */
export function useSmartAlerts(organisationId: string) {
  return useQuery({
    queryKey: SMART_ALERTS_QUERY_KEY(organisationId),
    enabled: organisationId !== "",
    queryFn: async () => {
      const result = await getSmartAlerts(organisationId);
      if (!result.ok) throw new Error(result.message);
      return result.view;
    },
  });
}

/** Saves them and shows what the server stored. */
export function useSaveSmartAlerts(organisationId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (settings: SmartAlertSettings) => {
      const result = await saveSmartAlerts(organisationId, settings);
      if (!result.ok) throw new Error(result.message);
      return result.view;
    },
    onSuccess: (view) => {
      queryClient.setQueryData(SMART_ALERTS_QUERY_KEY(organisationId), view);
    },
  });
}

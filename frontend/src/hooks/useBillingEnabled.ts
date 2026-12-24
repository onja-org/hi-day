"use client";

import { useContext } from "react";
import { useQuery } from "@tanstack/react-query";
import { IosAppSessionContext } from "@/components/IosAppSessionProvider";
import { getPublicConfig } from "@/lib/getPublicConfig";
import { DEFAULT_PUBLIC_CONFIG } from "@/lib/publicConfig";

export const publicConfigQueryKey = ["public-config"];

/**
 * Fetched once — the answer belongs to the deployment, not the session.
 * False while loading and false on failure, so nothing billing-shaped ever
 * flashes on an install that has none, and no caller needs a loading state.
 *
 * Also false in a session opened from the iPhone app, which must show no
 * billing (see `iosAppSession`). Invites then go out without the seat-charge
 * consent, as a manager's do, so an extra seat waits for the next invoice
 * instead of being charged on arrival (ADR 0033).
 */
export function useBillingEnabled(): boolean {
  const openedFromIosApp = useContext(IosAppSessionContext);
  const { data } = useQuery({
    queryKey: publicConfigQueryKey,
    queryFn: getPublicConfig,
    staleTime: Infinity,
    gcTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: 1,
  });

  return !openedFromIosApp && (data ?? DEFAULT_PUBLIC_CONFIG).billingEnabled;
}

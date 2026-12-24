import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { IosAppSessionProvider } from "@/components/IosAppSessionProvider";
import { publicConfigQueryKey, useBillingEnabled } from "@/hooks/useBillingEnabled";

function billingEnabledWhen(openedFromIosApp: boolean): boolean {
  const client = new QueryClient();
  client.setQueryData(publicConfigQueryKey, { billingEnabled: true });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <IosAppSessionProvider openedFromIosApp={openedFromIosApp}>
        {children}
      </IosAppSessionProvider>
    </QueryClientProvider>
  );
  return renderHook(() => useBillingEnabled(), { wrapper }).result.current;
}

describe("useBillingEnabled on an installation that bills", () => {
  it("is on in a normal browser", () => {
    expect(billingEnabledWhen(false)).toBe(true);
  });

  it("is off when opened from the iPhone app", () => {
    expect(billingEnabledWhen(true)).toBe(false);
  });
});

"use client";

import { createContext } from "react";
import type { ReactNode } from "react";

/** Whether this browser session was opened from the iPhone app. */
export const IosAppSessionContext = createContext(false);

type IosAppSessionProviderProps = {
  openedFromIosApp: boolean;
  children: ReactNode;
};

/** Hands the server's answer to Client Components, so billing is already
 * hidden in the first render rather than flashing before a check. */
export function IosAppSessionProvider({
  openedFromIosApp,
  children,
}: IosAppSessionProviderProps) {
  return (
    <IosAppSessionContext value={openedFromIosApp}>
      {children}
    </IosAppSessionContext>
  );
}

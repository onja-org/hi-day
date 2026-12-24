import type { ReactNode } from "react";
import { InfoMessage } from "@/components/InfoMessage";
import { isOpenedFromIosApp } from "@/lib/isOpenedFromIosApp";

type BillingLayoutProps = {
  children: ReactNode;
};

/** Refuses every Billing page to a session opened from the iPhone app. No
 * price, button or link, and no hint of where to pay: Apple counts that as
 * steering people to an outside payment. */
export default async function BillingLayout({ children }: BillingLayoutProps) {
  if (await isOpenedFromIosApp()) {
    return <InfoMessage message="Billing isn't available here." />;
  }

  return children;
}

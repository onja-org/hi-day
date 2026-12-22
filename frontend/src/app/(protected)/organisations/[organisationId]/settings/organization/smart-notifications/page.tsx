import type { Metadata } from "next";
import { SmartAlertsSettings } from "@/components/settings/SmartAlertsSettings";

export const metadata: Metadata = { title: "Smart notifications · Settings" };

export default function SmartNotificationsSettingsPage() {
  return <SmartAlertsSettings />;
}

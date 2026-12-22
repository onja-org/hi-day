import type { Metadata } from "next";
import { LocationSettings } from "@/components/settings/LocationSettings";

export const metadata: Metadata = { title: "Location · Settings" };

export default function LocationSettingsPage() {
  return <LocationSettings />;
}

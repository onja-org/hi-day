"use client";

import { useCurrentOrganisation } from "@/hooks/useCurrentOrganisation";
import { JobSitesPanel } from "./JobSitesPanel";
import { LocationTrackingPanel } from "./LocationTrackingPanel";

/** Settings › Activity & tracking › Location: the on/off switch for phone
 * location stamps, and the Job sites list once it's on. */
export function LocationSettings() {
  const organisationQuery = useCurrentOrganisation();
  const isOn = organisationQuery.data?.locationTracking ?? false;

  return (
    <div className="flex flex-col gap-10">
      <LocationTrackingPanel />
      {isOn && <JobSitesPanel />}
    </div>
  );
}

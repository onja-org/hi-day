import type { LocationStamp } from "@/types/timeEntry";
import { formatCoordinates } from "./formatCoordinates";

/** The Job site a start or stop was made at, or where it was when it fell
 * outside every site. */
export function locationLabel(stamp: LocationStamp): string {
  return stamp.jobSiteName ?? formatCoordinates(stamp);
}

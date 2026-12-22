/**
 * Phone location stamps and Job sites (ADR-0042).
 *
 * When an Organisation turns `locationTracking` on, a phone reports where it
 * was at the moment its timer started and stopped — nothing in between —
 * and the server names the Job site it was at, if any.
 */

/**
 * `false`: location is opt-in per Organisation. Turning it on changes what
 * hiday collects about people, so it is never on by default.
 */
export const DEFAULT_LOCATION_TRACKING = false;

export const JOB_SITE_NAME_MAX_LENGTH = 100;

/** A site smaller than a phone's typical outdoor accuracy would rarely match. */
export const JOB_SITE_MIN_RADIUS_METERS = 50;
export const JOB_SITE_MAX_RADIUS_METERS = 5000;
export const JOB_SITE_DEFAULT_RADIUS_METERS = 150;

/**
 * Not a technical limit. A phone can only watch a handful of places for
 * arrival reminders at once (it picks the nearest), and a list longer than
 * this stops being manageable by hand.
 */
export const MAX_JOB_SITES = 200;

/**
 * A fix worse than this says little about where somebody was — a phone
 * placing itself by cell tower can be kilometres out — so it is not kept.
 */
export const MAX_ACCEPTED_ACCURACY_METERS = 5000;

/** A position as the phone reported it, cleaned. */
export interface LocationFix {
  latitude: number;
  longitude: number;
  accuracyMeters: number;
}

/** A fix as it is stored on a Time entry. */
export interface LocationStamp extends LocationFix {
  /** The Job site it fell in, copied at the time so a later rename or
   *  deletion never rewrites history. */
  jobSiteName: string | null;
}

/**
 * Reads whatever the phone sent as a location, or null.
 *
 * Deliberately forgiving: the location rides on a start or stop, and a
 * phone treats a 400 as "refused for good" and drops the tap (ADR-0025).
 * Losing somebody's hours over a bad GPS fix would be far worse than
 * losing the fix, so anything unusable is dropped silently instead of
 * being validated.
 */
export function cleanLocation(raw: unknown): LocationFix | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { latitude, longitude, accuracyMeters } = raw as Record<
    string,
    unknown
  >;
  if (
    typeof latitude !== 'number' ||
    typeof longitude !== 'number' ||
    typeof accuracyMeters !== 'number'
  ) {
    return null;
  }
  if (
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude) ||
    !Number.isFinite(accuracyMeters)
  ) {
    return null;
  }
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
    return null;
  }
  // iOS reports an invalid fix as a negative accuracy.
  if (accuracyMeters < 0 || accuracyMeters > MAX_ACCEPTED_ACCURACY_METERS) {
    return null;
  }
  return {
    latitude,
    longitude,
    accuracyMeters: Math.round(accuracyMeters),
  };
}

const EARTH_RADIUS_METERS = 6_371_000;

/** Great-circle distance between two points, in metres. */
export function distanceMeters(
  a: { latitude: number; longitude: number },
  b: { latitude: number; longitude: number },
): number {
  const toRadians = (degrees: number) => (degrees * Math.PI) / 180;
  const dLat = toRadians(b.latitude - a.latitude);
  const dLon = toRadians(b.longitude - a.longitude);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(a.latitude)) *
      Math.cos(toRadians(b.latitude)) *
      Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(h)));
}

export interface JobSiteArea {
  name: string;
  latitude: number;
  longitude: number;
  radiusMeters: number;
}

/**
 * The Job site a fix falls inside, nearest first when sites overlap. Only
 * the reported position counts, not its accuracy circle: a vague fix near a
 * site is not evidence of being there.
 */
export function jobSiteAt(
  fix: LocationFix,
  sites: readonly JobSiteArea[],
): JobSiteArea | null {
  let best: { site: JobSiteArea; distance: number } | null = null;
  for (const site of sites) {
    const distance = distanceMeters(fix, site);
    if (distance > site.radiusMeters) continue;
    if (!best || distance < best.distance) best = { site, distance };
  }
  return best?.site ?? null;
}

import type { TimeEntry } from '../database/entities/time-entry.entity';
import type { LocationStamp } from '../organisations/location-tracking';

/**
 * The location columns on a Time entry, read and written as one stamp per
 * end (ADR-0042). A stamp belongs to the tap that made it: the start's to
 * the piece that begins at the tapped start, the stop's to the piece that
 * ends at the tapped stop. Nothing here ever copies one onto a second row.
 */
export type LocationEnd = 'start' | 'stop';

type LocationColumns = Pick<
  TimeEntry,
  | 'startLatitude'
  | 'startLongitude'
  | 'startAccuracyMeters'
  | 'startJobSiteName'
  | 'stopLatitude'
  | 'stopLongitude'
  | 'stopAccuracyMeters'
  | 'stopJobSiteName'
>;

export function locationColumns(
  end: LocationEnd,
  stamp: LocationStamp | null,
): Partial<LocationColumns> {
  const latitude = stamp?.latitude ?? null;
  const longitude = stamp?.longitude ?? null;
  const accuracyMeters = stamp?.accuracyMeters ?? null;
  const jobSiteName = stamp?.jobSiteName ?? null;
  return end === 'start'
    ? {
        startLatitude: latitude,
        startLongitude: longitude,
        startAccuracyMeters: accuracyMeters,
        startJobSiteName: jobSiteName,
      }
    : {
        stopLatitude: latitude,
        stopLongitude: longitude,
        stopAccuracyMeters: accuracyMeters,
        stopJobSiteName: jobSiteName,
      };
}

export function readLocation(
  entry: Partial<LocationColumns>,
  end: LocationEnd,
): LocationStamp | null {
  const [latitude, longitude, accuracyMeters, jobSiteName] =
    end === 'start'
      ? [
          entry.startLatitude,
          entry.startLongitude,
          entry.startAccuracyMeters,
          entry.startJobSiteName,
        ]
      : [
          entry.stopLatitude,
          entry.stopLongitude,
          entry.stopAccuracyMeters,
          entry.stopJobSiteName,
        ];
  if (
    latitude === null ||
    latitude === undefined ||
    longitude === null ||
    longitude === undefined
  ) {
    return null;
  }
  return {
    latitude,
    longitude,
    accuracyMeters: accuracyMeters ?? 0,
    jobSiteName: jobSiteName ?? null,
  };
}

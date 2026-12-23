import { APP_EVENT_SAMPLE_SECONDS } from '../common/app-event-samples.util';
import {
  findEntryCovering,
  TimeEntryCoverageWindow,
} from '../common/time-entry-coverage.util';
import type {
  WorkItemKind,
  WorkLabel,
} from '../database/entities/work-classification.entity';

/** Each app reading stands for this much foreground time — see AppEventsService. */
export const APP_SAMPLE_SECONDS = APP_EVENT_SAMPLE_SECONDS;

export interface WorkTimeSplit {
  coreSeconds: number;
  nonCoreSeconds: number;
  unclassifiedSeconds: number;
}

/** A label lookup keyed by `labelKey(kind, name)`. */
export type WorkLabels = Map<string, WorkLabel>;

export const labelKey = (kind: WorkItemKind, name: string): string =>
  `${kind}:${name}`;

interface AppReading {
  appName: string;
  sampledAt: Date;
}

interface SiteVisit {
  host: string;
  startedAt: Date;
  endedAt: Date;
}

/** One app or website, as it is labelled. */
export interface WorkItem {
  kind: WorkItemKind;
  name: string;
}

/**
 * Each app reading a Time entry covers, as the app or website it counts
 * for, with that item's label (`undefined` when unlabelled). Each stands
 * for `APP_SAMPLE_SECONDS`:
 *
 * - Only readings a Time entry covers count, as everywhere else app time
 *   is shown — off the timer there's nothing to attribute them to.
 * - While a website visit covers the reading, it counts as that site — a
 *   browser is core or not depending on what's open in it. A visit only
 *   runs while its browser has focus, so the two always agree. With no
 *   site recorded (apps-only tracking, or a page whose address couldn't be
 *   read) it counts as the browser itself.
 *
 * `readings` and `visits` must each be sorted by time.
 */
function* coveredReadings(
  readings: AppReading[],
  visits: SiteVisit[],
  entries: TimeEntryCoverageWindow[],
  labels: WorkLabels,
): Generator<WorkItem & { label: WorkLabel | undefined }> {
  let visitIndex = 0;

  for (const reading of readings) {
    if (!findEntryCovering(entries, reading.sampledAt)) continue;

    const at = reading.sampledAt.getTime();
    while (
      visitIndex < visits.length &&
      visits[visitIndex].endedAt.getTime() <= at
    ) {
      visitIndex += 1;
    }
    const visit = visits[visitIndex];
    const onSite = visit !== undefined && visit.startedAt.getTime() <= at;
    const item: WorkItem = onSite
      ? { kind: 'site', name: visit.host }
      : { kind: 'app', name: reading.appName };

    yield { ...item, label: labels.get(labelKey(item.kind, item.name)) };
  }
}

/**
 * How a member's tracked app time splits into core, non-core and
 * unclassified (see `coveredReadings` for what counts as what). No label
 * is "unclassified", never non-core.
 */
export function splitWorkTime(
  readings: AppReading[],
  visits: SiteVisit[],
  entries: TimeEntryCoverageWindow[],
  labels: WorkLabels,
): WorkTimeSplit {
  return nonCoreBreakdown(readings, visits, entries, labels).split;
}

export interface NonCoreItem extends WorkItem {
  seconds: number;
}

/**
 * `splitWorkTime`, plus the non-core apps and websites that make up the
 * non-core time, most time first.
 */
export function nonCoreBreakdown(
  readings: AppReading[],
  visits: SiteVisit[],
  entries: TimeEntryCoverageWindow[],
  labels: WorkLabels,
): { split: WorkTimeSplit; nonCoreItems: NonCoreItem[] } {
  const split: WorkTimeSplit = {
    coreSeconds: 0,
    nonCoreSeconds: 0,
    unclassifiedSeconds: 0,
  };
  const nonCore = new Map<string, NonCoreItem>();

  for (const item of coveredReadings(readings, visits, entries, labels)) {
    if (item.label === 'core') {
      split.coreSeconds += APP_SAMPLE_SECONDS;
    } else if (item.label === 'non_core') {
      split.nonCoreSeconds += APP_SAMPLE_SECONDS;
      const key = labelKey(item.kind, item.name);
      const total = nonCore.get(key) ?? {
        kind: item.kind,
        name: item.name,
        seconds: 0,
      };
      total.seconds += APP_SAMPLE_SECONDS;
      nonCore.set(key, total);
    } else {
      split.unclassifiedSeconds += APP_SAMPLE_SECONDS;
    }
  }

  return {
    split,
    nonCoreItems: [...nonCore.values()].sort(
      (a, b) => b.seconds - a.seconds || a.name.localeCompare(b.name),
    ),
  };
}

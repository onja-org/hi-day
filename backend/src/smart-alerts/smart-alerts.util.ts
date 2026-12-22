/**
 * Smart alerts: what an admin asks to be told about each morning — people
 * who worked much less or more than expected, and people who spent a lot
 * of a day on non-work apps and websites. This file is only the settings;
 * the checks and the email live elsewhere.
 *
 * Every save is kept, dated, rather than overwritten, so a change applies
 * from the next day or week: a period is checked with the settings that
 * were in place when it began (`settingsInEffect`). Leaving someone out is
 * the exception: it applies straight away, since a person left out is
 * never flagged.
 */

export const ALERT_PERIODS = ['daily', 'weekly', 'both'] as const;
export type AlertPeriods = (typeof ALERT_PERIODS)[number];

export const NON_WORK_MODES = ['minutes', 'percent'] as const;
export type NonWorkMode = (typeof NON_WORK_MODES)[number];

/** Worked less (or more) than expected. */
export interface HoursAlertSettings {
  enabled: boolean;
  periods: AlertPeriods;
  /** How far off expected is still fine; beyond this, the person is flagged. */
  toleranceMinutes: number;
  /** `null` is everyone; otherwise only members of these teams. */
  teamIds: string[] | null;
}

/** Too much non-work time in one day. */
export interface NonWorkAlertSettings {
  enabled: boolean;
  /** Which of the two limits applies. Both values are kept, so switching
   * back and forth doesn't lose what the admin typed. */
  mode: NonWorkMode;
  minutes: number;
  /** Share of the day's tracked time, 1–100. */
  percent: number;
  teamIds: string[] | null;
}

export interface SmartAlertSettings {
  underHours: HoursAlertSettings;
  overHours: HoursAlertSettings;
  nonWork: NonWorkAlertSettings;
  /** Never flagged by any alert, even when their team is included. */
  excludedMembershipIds: string[];
}

/** Everything off, so nobody gets an email they didn't ask for. */
export const DEFAULT_SMART_ALERT_SETTINGS: SmartAlertSettings = {
  underHours: {
    enabled: false,
    periods: 'daily',
    toleranceMinutes: 60,
    teamIds: null,
  },
  overHours: {
    enabled: false,
    periods: 'daily',
    toleranceMinutes: 60,
    teamIds: null,
  },
  nonWork: {
    enabled: false,
    mode: 'minutes',
    minutes: 60,
    percent: 20,
    teamIds: null,
  },
  excludedMembershipIds: [],
};

/**
 * A stored copy, filled in with today's defaults for anything it lacks —
 * so a setting added later doesn't break copies saved before it existed.
 */
export function withDefaults(
  stored: Partial<SmartAlertSettings> | null | undefined,
): SmartAlertSettings {
  const defaults = DEFAULT_SMART_ALERT_SETTINGS;
  return {
    underHours: { ...defaults.underHours, ...stored?.underHours },
    overHours: { ...defaults.overHours, ...stored?.overHours },
    nonWork: { ...defaults.nonWork, ...stored?.nonWork },
    excludedMembershipIds:
      stored?.excludedMembershipIds ?? defaults.excludedMembershipIds,
  };
}

/**
 * The settings a day or week is checked with: the last copy saved before
 * that period began. A change made partway through a day or week waits
 * for the next one. With no copy that old, every alert is off.
 *
 * The people left out always come from the newest copy, whenever it was
 * saved: someone left out is never flagged, not even for the day the
 * admin left them out.
 */
export function settingsInEffect(
  versions: readonly {
    createdAt: Date;
    settings: Partial<SmartAlertSettings>;
  }[],
  periodStart: Date,
): SmartAlertSettings {
  let inEffect: (typeof versions)[number] | undefined;
  let newest: (typeof versions)[number] | undefined;
  for (const version of versions) {
    const savedAt = version.createdAt.getTime();
    if (!newest || savedAt > newest.createdAt.getTime()) newest = version;
    if (savedAt > periodStart.getTime()) continue;
    if (!inEffect || savedAt > inEffect.createdAt.getTime()) {
      inEffect = version;
    }
  }
  return {
    ...withDefaults(inEffect?.settings),
    excludedMembershipIds: withDefaults(newest?.settings).excludedMembershipIds,
  };
}

/** Every team and person the settings name, so a save can check they all
 * belong to the Organisation. */
export function referencedIds(settings: SmartAlertSettings): {
  teamIds: string[];
  membershipIds: string[];
} {
  const teamIds = new Set<string>();
  for (const alert of [
    settings.underHours,
    settings.overHours,
    settings.nonWork,
  ]) {
    for (const id of alert.teamIds ?? []) teamIds.add(id);
  }
  return {
    teamIds: [...teamIds],
    membershipIds: [...new Set(settings.excludedMembershipIds)],
  };
}

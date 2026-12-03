/** Which timer clients a member may track time from. */
export type AllowedApps = 'all' | 'desktop_only' | 'mobile_only';

export const ALLOWED_APPS_VALUES: readonly AllowedApps[] = [
  'all',
  'desktop_only',
  'mobile_only',
];

export const DEFAULT_ALLOWED_APPS: AllowedApps = 'all';

/**
 * Shared by the check on `start` and the sweep that stops timers when the
 * setting changes, so the two cannot disagree. `source` is a
 * `TimeEntrySource`, typed as a string to avoid an entity import here.
 */
export function isTimerSourceAllowed(
  source: string,
  allowed: AllowedApps,
): boolean {
  if (allowed === 'all') return true;
  if (allowed === 'desktop_only') return source === 'agent';
  return source === 'mobile';
}

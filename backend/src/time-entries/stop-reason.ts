/**
 * Why Hi Day, rather than the person, ended a Time entry — so an admin can
 * read it off the timesheet instead of asking. `null` on an entry means
 * the person stopped it (or an older app that did not say).
 *
 * `no_contact` and `page_no_contact` (the same, for a web timer whose page
 * went quiet) are never stored: the sweeper's `closedAsAbandoned` already
 * says it, and the summary derives it from that.
 */
export const STOP_REASONS = [
  'idle',
  'sleep',
  'shutdown',
  'app_quit',
  'app_update',
  'app_closed_unexpectedly',
  'daily_limit',
  'weekly_limit',
  'app_not_allowed',
] as const;

export type StoredStopReason = (typeof STOP_REASONS)[number];
export type StopReason = StoredStopReason | 'no_contact' | 'page_no_contact';

/**
 * A Device drops a stop the server refuses, so an unknown or malformed
 * reason — from a newer app, say — is kept as none rather than refused.
 */
export function cleanStopReason(value: unknown): StoredStopReason | null {
  return typeof value === 'string' &&
    (STOP_REASONS as readonly string[]).includes(value)
    ? (value as StoredStopReason)
    : null;
}

/** Three missed polls (they run every 15 s): long enough to ride out one
 * slow answer, short enough that a dropped connection shows within a
 * minute. */
export const DISCONNECTED_AFTER_MS = 45_000;

/**
 * Whether a running web timer has stopped reaching the server, so its clock
 * must not keep counting as if it were recording. `lastHeardAtMs` is when
 * the last poll succeeded (0 before the first), `lastPollFailed` whether
 * the latest one gave up after its retries, and `browserOffline` whether
 * the browser itself says it has no network, which holds polls back rather
 * than failing them. A tab the browser froze counts too: once it wakes, its
 * last answer is simply old.
 */
export function isTimerDisconnected(
  lastHeardAtMs: number,
  nowMs: number,
  lastPollFailed: boolean,
  browserOffline: boolean,
): boolean {
  if (lastHeardAtMs === 0) return false;
  return (
    browserOffline ||
    lastPollFailed ||
    nowMs - lastHeardAtMs > DISCONNECTED_AFTER_MS
  );
}

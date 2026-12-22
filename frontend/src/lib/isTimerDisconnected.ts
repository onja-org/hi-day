/** Three missed polls (they run every 15 s): long enough to ride out one
 * slow answer and the Wi-Fi coming back after a sleep, short enough that a
 * dropped connection shows within a minute. */
export const DISCONNECTED_AFTER_MS = 45_000;

/**
 * Whether a running web timer has stopped reaching the server, so its clock
 * must not keep counting as if it were recording. `lastHeardAtMs` is when
 * the last poll succeeded (0 before the first), and `wokeAtMs` when the page
 * last came back from a sleep or a frozen tab (0 if it never did).
 *
 * Only time the page was awake counts as silence. A page can't poll while
 * the computer sleeps, and the server keeps a timer running for 30 minutes
 * without hearing from it, so a short sleep must not show "Not connected"
 * before the page has even had a chance to ask again. For the same reason a
 * single failed poll doesn't count: the next one may well answer.
 */
export function isTimerDisconnected(
  lastHeardAtMs: number,
  nowMs: number,
  wokeAtMs: number,
): boolean {
  if (lastHeardAtMs === 0) return false;
  return nowMs - Math.max(lastHeardAtMs, wokeAtMs) > DISCONNECTED_AFTER_MS;
}

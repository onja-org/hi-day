import { useQuery } from "@tanstack/react-query";
import { getCurrentTimeEntry } from "@/lib/getCurrentTimeEntry";

// Matches the desktop agent's own poll interval (see
// desktop/src/renderer/renderer.ts) so a timer started on one surface
// shows up on the other within the same window.
/** Shared with `useDashboardSummary`, which has to refresh in step with it. */
export const CURRENT_TIME_ENTRY_POLL_INTERVAL_MS = 15_000;

const RETRY_AFTER_FAILED_POLL_MS = 3_000;

export const CURRENT_TIME_ENTRY_QUERY_KEY = (organisationId: string) => [
  "time-entries",
  organisationId,
  "current",
];

export function useCurrentTimeEntry(organisationId: string) {
  return useQuery({
    queryKey: CURRENT_TIME_ENTRY_QUERY_KEY(organisationId),
    queryFn: async () => {
      const result = await getCurrentTimeEntry(organisationId);
      if (!result.ok) {
        throw new Error(result.message);
      }
      return result.data;
    },
    // After a failed poll, try again soon, so the Wi-Fi coming back after a
    // sleep is noticed within seconds rather than at the next full interval.
    refetchInterval: (query) =>
      query.state.status === "error"
        ? RETRY_AFTER_FAILED_POLL_MS
        : CURRENT_TIME_ENTRY_POLL_INTERVAL_MS,
    // This poll is also the web timer's heartbeat (see the backend's
    // `closeWebEntriesThatWentAway`): a tab left behind another window must
    // keep polling, or a timer somebody is still using would be closed.
    refetchIntervalInBackground: true,
    // Always ask the server, whatever the browser says about the network. A
    // poll held back as "offline" can stay held after the computer wakes
    // from sleep, and every later poll waits behind it, so the timer stayed
    // "Not connected" until the page was reloaded.
    networkMode: "always",
    // A retry pauses while the tab is hidden and blocks later polls the same
    // way. The next poll, 15 s later, is the retry.
    retry: false,
  });
}

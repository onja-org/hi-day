import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { answerCutWhileAway } from "@/lib/answerCutWhileAway";
import { NO_AWAY_STATE, nextAwayState } from "@/lib/nextAwayState";
import type { CutWhileAway, CutWhileAwayAnswer } from "@/types/timeEntry";

// Per browser: a past-day notice is shown once, not on every page load.
const DISMISSED_KEY = "web-timer-cut-notice-dismissed";

function readDismissed(): string | null {
  try {
    return window.localStorage.getItem(DISMISSED_KEY);
  } catch {
    return null;
  }
}

/**
 * The question the server asks when it stopped the web timer while this
 * page was quiet (ADR-0028's idle hold, applied to the web): Keep or
 * Discard on the day it stopped, a notice after that, and a notice when a
 * timer started elsewhere settled it unanswered.
 */
export function useCutWhileAway(
  organisationId: string,
  reported: CutWhileAway | null,
  /** `dataUpdatedAt` of the poll that reported it: one step per poll. */
  reportedAt: number,
  onStarted: () => void,
) {
  const [state, setState] = useState(NO_AWAY_STATE);
  const [seenAt, setSeenAt] = useState(0);
  // Closed for this page only, by entry, so a later cut is still asked.
  const [hiddenId, setHiddenId] = useState<string | null>(null);
  const [dismissedId, setDismissedId] = useState<string | null>(() =>
    typeof window === "undefined" ? null : readDismissed(),
  );
  const [error, setError] = useState<string | null>(null);

  const mutation = useMutation({
    mutationFn: (answer: CutWhileAwayAnswer) =>
      answerCutWhileAway(
        organisationId,
        state.question!.entryId,
        answer,
        state.question!.returnedAt,
      ),
    onSuccess: (result) => {
      if (!result.ok) {
        // A refused restart keeps the question open, with why.
        setError(result.message);
        return;
      }
      setError(null);
      setState(NO_AWAY_STATE);
      onStarted();
    },
  });

  if (reportedAt !== seenAt) {
    setSeenAt(reportedAt);
    setState(nextAwayState(state, reported, mutation.isPending, hiddenId));
  }

  const question =
    state.question &&
    state.question.entryId !== hiddenId &&
    !(!state.question.canKeep && state.question.entryId === dismissedId)
      ? state.question
      : null;

  return {
    question,
    settledElsewhere: state.settledElsewhere,
    error,
    isAnswering: mutation.isPending,
    onAnswer: (answer: CutWhileAwayAnswer) => mutation.mutate(answer),
    /** Closes the question for this page only; it's asked again on the next
     * page load. A past-day notice stays dismissed in this browser. */
    onClose: () => {
      if (state.question && !state.question.canKeep) {
        try {
          window.localStorage.setItem(DISMISSED_KEY, state.question.entryId);
        } catch {
          // Without storage it just shows again next time.
        }
        setDismissedId(state.question.entryId);
      } else {
        setHiddenId(state.question?.entryId ?? null);
      }
    },
    onDismissSettled: () =>
      setState((current) => ({ ...current, settledElsewhere: null })),
  };
}

export type CutWhileAwayState = ReturnType<typeof useCutWhileAway>;

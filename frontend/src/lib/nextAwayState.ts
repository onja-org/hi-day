import type { CutWhileAway } from "@/types/timeEntry";

export type AwayState = {
  /** The question being shown, as first seen: its `returnedAt` is when the
   * person came back, which Discard needs, not the latest poll's clock. */
  question: CutWhileAway | null;
  /** A question that went away unanswered because a timer started some
   * other way, so the person is told the time away wasn't kept. */
  settledElsewhere: CutWhileAway | null;
};

export const NO_AWAY_STATE: AwayState = {
  question: null,
  settledElsewhere: null,
};

/**
 * What the page shows after a poll reported `reported`. `answering` is true
 * while this page's own answer is in flight, so its effect on the poll isn't
 * mistaken for a timer started elsewhere. `closedEntryId` is a question the
 * person closed on this page without answering: whatever settles it after
 * that, they chose not to say, so there's nothing to tell them.
 */
export function nextAwayState(
  state: AwayState,
  reported: CutWhileAway | null,
  answering: boolean,
  closedEntryId: string | null = null,
): AwayState {
  if (reported) {
    const same = state.question?.entryId === reported.entryId;
    return {
      // The day can end while the question is open, so canKeep follows the
      // server; the first returnedAt is kept.
      question: same
        ? { ...state.question!, canKeep: reported.canKeep }
        : reported,
      settledElsewhere: null,
    };
  }

  const dropped = state.question;
  return {
    question: null,
    settledElsewhere:
      dropped?.canKeep && !answering && dropped.entryId !== closedEntryId
        ? dropped
        : state.settledElsewhere,
  };
}

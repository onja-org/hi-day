import { describe, expect, it } from "vitest";
import { NO_AWAY_STATE, nextAwayState } from "@/lib/nextAwayState";
import type { CutWhileAway } from "@/types/timeEntry";

function cut(overrides: Partial<CutWhileAway> = {}): CutWhileAway {
  return {
    entryId: "te-1",
    startedAt: "2026-11-19T04:28:41.000Z",
    endedAt: "2026-11-19T04:30:46.000Z",
    projectId: "p-1",
    taskId: null,
    returnedAt: "2026-11-19T06:10:00.000Z",
    canKeep: true,
    ...overrides,
  };
}

describe("nextAwayState", () => {
  it("shows a question the server reports", () => {
    expect(nextAwayState(NO_AWAY_STATE, cut(), false)).toEqual({
      question: cut(),
      settledElsewhere: null,
    });
  });

  it("keeps the first return time across later polls", () => {
    const first = nextAwayState(NO_AWAY_STATE, cut(), false);

    const later = nextAwayState(
      first,
      cut({ returnedAt: "2026-11-19T06:30:00.000Z" }),
      false,
    );

    expect(later.question?.returnedAt).toBe("2026-11-19T06:10:00.000Z");
  });

  it("follows the server when the day ends while the question is open", () => {
    const first = nextAwayState(NO_AWAY_STATE, cut(), false);

    const later = nextAwayState(first, cut({ canKeep: false }), false);

    expect(later.question?.canKeep).toBe(false);
  });

  it("says the time wasn't kept when a timer started elsewhere settled it", () => {
    const first = nextAwayState(NO_AWAY_STATE, cut(), false);

    expect(nextAwayState(first, null, false)).toEqual({
      question: null,
      settledElsewhere: cut(),
    });
  });

  it("says nothing when this page's own answer settled it", () => {
    const first = nextAwayState(NO_AWAY_STATE, cut(), false);

    expect(nextAwayState(first, null, true)).toEqual(NO_AWAY_STATE);
  });

  it("says nothing when the person closed the question unanswered first", () => {
    const first = nextAwayState(NO_AWAY_STATE, cut(), false);

    expect(nextAwayState(first, null, false, "te-1")).toEqual(NO_AWAY_STATE);
  });

  it("still says so when a different question was the one closed", () => {
    const first = nextAwayState(NO_AWAY_STATE, cut(), false);

    expect(nextAwayState(first, null, false, "te-0").settledElsewhere).toEqual(
      cut(),
    );
  });

  it("says nothing when a past-day notice goes away", () => {
    const first = nextAwayState(NO_AWAY_STATE, cut({ canKeep: false }), false);

    expect(nextAwayState(first, null, false)).toEqual(NO_AWAY_STATE);
  });
});

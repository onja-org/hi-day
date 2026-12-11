import { describe, expect, it } from "vitest";
import {
  DISCONNECTED_AFTER_MS,
  isTimerDisconnected,
} from "@/lib/isTimerDisconnected";

const heardAt = 1_000_000;

describe("isTimerDisconnected", () => {
  it("is connected while polls keep answering", () => {
    expect(isTimerDisconnected(heardAt, heardAt + 15_000, false, false)).toBe(
      false,
    );
  });

  it("is connected right up to the limit", () => {
    expect(
      isTimerDisconnected(
        heardAt,
        heardAt + DISCONNECTED_AFTER_MS,
        false,
        false,
      ),
    ).toBe(false);
  });

  it("is disconnected once no poll has answered for longer than the limit", () => {
    expect(
      isTimerDisconnected(
        heardAt,
        heardAt + DISCONNECTED_AFTER_MS + 1,
        false,
        false,
      ),
    ).toBe(true);
  });

  it("is disconnected as soon as a poll gives up", () => {
    expect(isTimerDisconnected(heardAt, heardAt + 1_000, true, false)).toBe(
      true,
    );
  });

  it("is disconnected when a frozen tab wakes with an old answer", () => {
    expect(
      isTimerDisconnected(heardAt, heardAt + 2 * 60 * 60_000, false, false),
    ).toBe(true);
  });

  it("is disconnected at once when the browser says it is offline", () => {
    expect(isTimerDisconnected(heardAt, heardAt + 1_000, false, true)).toBe(
      true,
    );
  });

  it("says nothing before the first poll has answered", () => {
    expect(isTimerDisconnected(0, heardAt, true, false)).toBe(false);
  });
});

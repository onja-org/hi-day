import { describe, expect, it } from "vitest";
import {
  DISCONNECTED_AFTER_MS,
  isTimerDisconnected,
} from "@/lib/isTimerDisconnected";

const heardAt = 1_000_000;

describe("isTimerDisconnected", () => {
  it("is connected while polls keep answering", () => {
    expect(isTimerDisconnected(heardAt, heardAt + 15_000, 0)).toBe(false);
  });

  it("is connected right up to the limit", () => {
    expect(
      isTimerDisconnected(heardAt, heardAt + DISCONNECTED_AFTER_MS, 0),
    ).toBe(false);
  });

  it("is disconnected once no poll has answered for longer than the limit", () => {
    expect(
      isTimerDisconnected(heardAt, heardAt + DISCONNECTED_AFTER_MS + 1, 0),
    ).toBe(true);
  });

  it("does not count a sleep as silence", () => {
    const wokeAt = heardAt + 3 * 60_000;
    expect(isTimerDisconnected(heardAt, wokeAt + 1_000, wokeAt)).toBe(false);
  });

  it("is connected while the network comes back after a wake", () => {
    const wokeAt = heardAt + 3 * 60_000;
    expect(
      isTimerDisconnected(heardAt, wokeAt + DISCONNECTED_AFTER_MS, wokeAt),
    ).toBe(false);
  });

  it("is disconnected once the page has been awake past the limit with no answer", () => {
    const wokeAt = heardAt + 3 * 60_000;
    expect(
      isTimerDisconnected(heardAt, wokeAt + DISCONNECTED_AFTER_MS + 1, wokeAt),
    ).toBe(true);
  });

  it("counts from the last answer when it came after the wake", () => {
    const wokeAt = heardAt - 60_000;
    expect(
      isTimerDisconnected(heardAt, heardAt + DISCONNECTED_AFTER_MS + 1, wokeAt),
    ).toBe(true);
  });

  it("says nothing before the first poll has answered", () => {
    expect(isTimerDisconnected(0, heardAt, 0)).toBe(false);
  });
});

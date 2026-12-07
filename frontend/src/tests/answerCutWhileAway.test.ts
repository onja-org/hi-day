import { afterEach, describe, expect, it, vi } from "vitest";
import { answerCutWhileAway } from "@/lib/answerCutWhileAway";

describe("answerCutWhileAway", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubOk() {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({ entry: { id: "te-2" }, message: "Timer started" }),
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("sends Keep without a return time", async () => {
    const fetchMock = stubOk();

    const result = await answerCutWhileAway(
      "org-1",
      "te-1",
      "keep",
      "2026-11-19T06:10:00.000Z",
    );

    expect(result).toEqual({
      ok: true,
      entry: { id: "te-2" },
      message: "Timer started",
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/backend/organisations/org-1/time-entries/te-1/away-answer",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ answer: "keep" }),
      }),
    );
  });

  it("sends Discard with when the page came back", async () => {
    const fetchMock = stubOk();

    await answerCutWhileAway(
      "org-1",
      "te-1",
      "discard",
      "2026-11-19T06:10:00.000Z",
    );

    expect(fetchMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        body: JSON.stringify({
          answer: "discard",
          returnedAt: "2026-11-19T06:10:00.000Z",
        }),
      }),
    );
  });

  it("surfaces the backend's error message when the restart is refused", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        json: () => Promise.resolve({ message: "Daily limit reached." }),
      }),
    );

    const result = await answerCutWhileAway("org-1", "te-1", "keep", "x");

    expect(result).toEqual({ ok: false, message: "Daily limit reached." });
  });

  it("returns a generic error message when the request throws", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network")));

    const result = await answerCutWhileAway("org-1", "te-1", "keep", "x");

    expect(result).toEqual({
      ok: false,
      message: "Something went wrong. Please try again.",
    });
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { markNotificationsRead } from "@/lib/markNotificationsRead";

describe("markNotificationsRead", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("marks one notification read", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);

    await expect(markNotificationsRead("7", "n1")).resolves.toEqual({ ok: true, message: "" });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/backend/organisations/7/notifications/n1/read",
      expect.objectContaining({ method: "POST", credentials: "include" }),
    );
  });

  it("marks them all read without an id", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);

    await markNotificationsRead("7");
    expect(fetchMock.mock.calls[0][0]).toBe("/api/backend/organisations/7/notifications/read");
  });

  it("returns a generic error message when the request throws", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network")));

    await expect(markNotificationsRead("7", "n1")).resolves.toEqual({
      ok: false,
      message: "Something went wrong. Please try again.",
    });
  });
});

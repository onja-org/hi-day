import { afterEach, describe, expect, it, vi } from "vitest";
import { getNotifications } from "@/lib/getNotifications";

describe("getNotifications", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads your latest notifications and unread count", async () => {
    const list = { unreadCount: 1, items: [] };
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve(list) });
    vi.stubGlobal("fetch", fetchMock);

    await expect(getNotifications("7", 5)).resolves.toEqual({ ok: true, message: "", list });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/backend/organisations/7/notifications?limit=5",
      expect.objectContaining({ credentials: "include" }),
    );
  });

  it("returns a generic error message when the request throws", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network")));

    await expect(getNotifications("7", 5)).resolves.toEqual({
      ok: false,
      message: "Something went wrong. Please try again.",
    });
  });
});

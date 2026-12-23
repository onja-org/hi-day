import { afterEach, describe, expect, it, vi } from "vitest";
import { clearNotifications } from "@/lib/clearNotifications";

describe("clearNotifications", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("clears your notifications", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);

    await expect(clearNotifications("7")).resolves.toEqual({ ok: true, message: "Notifications cleared" });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/backend/organisations/7/notifications",
      expect.objectContaining({ method: "DELETE", credentials: "include" }),
    );
  });

  it("returns a generic error message when the request throws", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network")));

    await expect(clearNotifications("7")).resolves.toEqual({
      ok: false,
      message: "Something went wrong. Please try again.",
    });
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { getNotification } from "@/lib/getNotification";

describe("getNotification", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads one notification", async () => {
    const notification = { id: "n1", lines: [] };
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve(notification) });
    vi.stubGlobal("fetch", fetchMock);

    await expect(getNotification("7", "n1")).resolves.toEqual({ ok: true, message: "", notification });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/backend/organisations/7/notifications/n1",
      expect.objectContaining({ credentials: "include" }),
    );
  });

  it("surfaces the backend's error message", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: false, json: () => Promise.resolve({ message: "Notification not found." }) }),
    );

    await expect(getNotification("7", "n1")).resolves.toEqual({ ok: false, message: "Notification not found." });
  });
});

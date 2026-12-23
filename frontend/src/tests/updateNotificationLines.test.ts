import { afterEach, describe, expect, it, vi } from "vitest";
import { updateNotificationLines } from "@/lib/updateNotificationLines";

describe("updateNotificationLines", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("marks people read", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);

    await expect(updateNotificationLines("7", "n1", { flagIds: ["f1", "f2"], action: "read" })).resolves.toEqual({
      ok: true,
      message: "",
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/backend/organisations/7/notifications/n1/flags/read",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ flagIds: ["f1", "f2"], read: true }) }),
    );
  });

  it("marks people unread", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);

    await updateNotificationLines("7", "n1", { flagIds: ["f1"], action: "unread" });
    expect(fetchMock.mock.calls[0][1].body).toBe(JSON.stringify({ flagIds: ["f1"], read: false }));
  });

  it("deletes people", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);

    await updateNotificationLines("7", "n1", { flagIds: ["f1"], action: "remove" });
    expect(fetchMock.mock.calls[0][0]).toBe("/api/backend/organisations/7/notifications/n1/flags/remove");
    expect(fetchMock.mock.calls[0][1].body).toBe(JSON.stringify({ flagIds: ["f1"] }));
  });

  it("returns a generic error message when the request throws", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network")));

    await expect(updateNotificationLines("7", "n1", { flagIds: ["f1"], action: "read" })).resolves.toEqual({
      ok: false,
      message: "Something went wrong. Please try again.",
    });
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { updateAlertEmailPreference } from "@/lib/updateAlertEmailPreference";

describe("updateAlertEmailPreference", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("patches your own setting and returns the new one", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ available: true, enabled: false }),
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(updateAlertEmailPreference("7", false)).resolves.toEqual({
      ok: true,
      message: "Alert email turned off",
      preference: { available: true, enabled: false },
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/backend/organisations/7/smart-alerts/email/me",
      expect.objectContaining({ method: "PATCH", body: JSON.stringify({ enabled: false }) }),
    );
  });

  it("surfaces the backend's error message", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        json: () => Promise.resolve({ message: "The alert email is not sent to you." }),
      }),
    );

    await expect(updateAlertEmailPreference("7", true)).resolves.toEqual({
      ok: false,
      message: "The alert email is not sent to you.",
    });
  });
});

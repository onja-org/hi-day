import { afterEach, describe, expect, it, vi } from "vitest";
import { getAlertEmailPreference } from "@/lib/getAlertEmailPreference";

describe("getAlertEmailPreference", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads your own alert email setting", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ available: true, enabled: true }),
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(getAlertEmailPreference("7")).resolves.toEqual({
      ok: true,
      message: "",
      preference: { available: true, enabled: true },
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/backend/organisations/7/smart-alerts/email/me",
      expect.objectContaining({ credentials: "include" }),
    );
  });

  it("returns a generic error message when the request throws", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network")));

    await expect(getAlertEmailPreference("7")).resolves.toEqual({
      ok: false,
      message: "Something went wrong. Please try again.",
    });
  });
});

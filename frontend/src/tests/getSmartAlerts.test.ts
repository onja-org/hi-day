import { afterEach, describe, expect, it, vi } from "vitest";
import { getSmartAlerts } from "@/lib/getSmartAlerts";

const VIEW = {
  settings: {
    underHours: { enabled: false, periods: "daily", toleranceMinutes: 60, teamIds: null },
    overHours: { enabled: false, periods: "daily", toleranceMinutes: 60, teamIds: null },
    nonWork: { enabled: false, mode: "minutes", minutes: 60, percent: 20, teamIds: null },
    excludedMembershipIds: [],
  },
  hasExpectedWeeklyHours: false,
};

describe("getSmartAlerts", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns the organisation's smart alert settings", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve(VIEW) });
    vi.stubGlobal("fetch", fetchMock);

    await expect(getSmartAlerts("100000")).resolves.toEqual({ ok: true, message: "", view: VIEW });
    expect(new URL(fetchMock.mock.calls[0][0] as string, "http://localhost").pathname).toBe(
      "/api/backend/organisations/100000/smart-alerts",
    );
  });

  it("passes the server's message on failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: false, json: () => Promise.resolve({ message: "Forbidden" }) }),
    );

    await expect(getSmartAlerts("100000")).resolves.toEqual({ ok: false, message: "Forbidden" });
  });

  it("falls back to a generic message when the request fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));

    const result = await getSmartAlerts("100000");
    expect(result.ok).toBe(false);
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { saveSmartAlerts } from "@/lib/saveSmartAlerts";
import type { SmartAlertSettings } from "@/types/smartAlerts";

const SETTINGS: SmartAlertSettings = {
  underHours: { enabled: true, periods: "both", toleranceMinutes: 90, teamIds: ["team-a"] },
  overHours: { enabled: false, periods: "daily", toleranceMinutes: 60, teamIds: null },
  nonWork: { enabled: true, mode: "percent", minutes: 60, percent: 20, teamIds: null },
  excludedMembershipIds: ["member-1"],
};

describe("saveSmartAlerts", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("puts the whole set of settings and returns what was stored", async () => {
    const view = { settings: SETTINGS, hasExpectedWeeklyHours: true };
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve(view) });
    vi.stubGlobal("fetch", fetchMock);

    await expect(saveSmartAlerts("100000", SETTINGS)).resolves.toEqual({ ok: true, message: "", view });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/organisations/100000/smart-alerts");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body as string)).toEqual(SETTINGS);
  });

  it("passes the server's first message on failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: false, json: () => Promise.resolve({ message: ["Unknown team."] }) }),
    );

    await expect(saveSmartAlerts("100000", SETTINGS)).resolves.toEqual({ ok: false, message: "Unknown team." });
  });

  it("falls back to a generic message when the request fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));

    const result = await saveSmartAlerts("100000", SETTINGS);
    expect(result.ok).toBe(false);
  });
});

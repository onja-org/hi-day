import { afterEach, describe, expect, it, vi } from "vitest";
import { getJobSites } from "@/lib/getJobSites";

describe("getJobSites", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns the organisation's job sites", async () => {
    const site = {
      id: "s-1",
      name: "Office",
      latitude: -18.9,
      longitude: 47.5,
      radiusMeters: 150,
    };
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve([site]),
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(getJobSites("org-1")).resolves.toEqual({
      ok: true,
      jobSites: [site],
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/backend/organisations/org-1/job-sites",
      expect.objectContaining({ credentials: "include" }),
    );
  });

  it("surfaces the server's refusal", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        json: () => Promise.resolve({ message: "Forbidden" }),
      }),
    );

    await expect(getJobSites("org-1")).resolves.toEqual({
      ok: false,
      message: "Forbidden",
    });
  });

  it("returns a generic error message when the request throws", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network")));

    await expect(getJobSites("org-1")).resolves.toEqual({
      ok: false,
      message: "Something went wrong. Please try again.",
    });
  });
});

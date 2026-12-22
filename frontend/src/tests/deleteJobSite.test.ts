import { afterEach, describe, expect, it, vi } from "vitest";
import { deleteJobSite } from "@/lib/deleteJobSite";

describe("deleteJobSite", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("deletes the job site", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ message: "Job site deleted" }),
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(deleteJobSite("org-1", "s-1")).resolves.toEqual({
      ok: true,
      message: "Job site deleted",
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/backend/organisations/org-1/job-sites/s-1",
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("returns a generic error message when the request throws", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network")));

    await expect(deleteJobSite("org-1", "s-1")).resolves.toEqual({
      ok: false,
      message: "Something went wrong. Please try again.",
    });
  });
});

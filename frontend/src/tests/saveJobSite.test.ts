import { afterEach, describe, expect, it, vi } from "vitest";
import { saveJobSite } from "@/lib/saveJobSite";

describe("saveJobSite", () => {
  const input = {
    name: "Office",
    latitude: -18.9,
    longitude: 47.5,
    radiusMeters: 150,
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubOk() {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          jobSite: { id: "s-1", ...input },
          message: "Job site added",
        }),
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("posts a new job site", async () => {
    const fetchMock = stubOk();

    await expect(saveJobSite("org-1", input)).resolves.toEqual({
      ok: true,
      jobSite: { id: "s-1", ...input },
      message: "Job site added",
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/backend/organisations/org-1/job-sites",
      expect.objectContaining({ method: "POST", body: JSON.stringify(input) }),
    );
  });

  it("puts a change to an existing one", async () => {
    const fetchMock = stubOk();

    await saveJobSite("org-1", input, "s-1");

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/backend/organisations/org-1/job-sites/s-1",
      expect.objectContaining({ method: "PUT" }),
    );
  });

  it("surfaces a duplicate-name refusal", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        json: () =>
          Promise.resolve({
            message: "A job site with that name already exists",
          }),
      }),
    );

    await expect(saveJobSite("org-1", input)).resolves.toEqual({
      ok: false,
      message: "A job site with that name already exists",
    });
  });

  it("returns a generic error message when the request throws", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network")));

    await expect(saveJobSite("org-1", input)).resolves.toEqual({
      ok: false,
      message: "Something went wrong. Please try again.",
    });
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { unsubscribeAlertEmail } from "@/lib/unsubscribeAlertEmail";

describe("unsubscribeAlertEmail", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("posts the token without credentials and names the organisation", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ organisationName: "Acme" }),
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(unsubscribeAlertEmail("tok")).resolves.toEqual({
      ok: true,
      message: "Alert email turned off",
      organisationName: "Acme",
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/backend/smart-alerts/unsubscribe",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ token: "tok" }) }),
    );
    expect(fetchMock.mock.calls[0][1]).not.toHaveProperty("credentials");
  });

  it("surfaces the backend's error message for a bad link", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        json: () => Promise.resolve({ message: "This link is not valid." }),
      }),
    );

    await expect(unsubscribeAlertEmail("bad")).resolves.toEqual({
      ok: false,
      message: "This link is not valid.",
    });
  });

  it("returns a generic error message when the request throws", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network")));

    await expect(unsubscribeAlertEmail("tok")).resolves.toEqual({
      ok: false,
      message: "Something went wrong. Please try again.",
    });
  });
});

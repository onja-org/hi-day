// @vitest-environment node
import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";

function open(path: string): Promise<Response> {
  return proxy(
    new NextRequest(`https://app.hiday.io${path}`, {
      headers: { cookie: "access_token=valid" },
    }),
  );
}

describe("proxy, for a link opened from the iPhone app", () => {
  it("remembers it for the browser session and drops the marker", async () => {
    const response = await open("/link-device?code=abc&source=ios-app");

    expect(response.headers.get("location")).toBe(
      "https://app.hiday.io/link-device?code=abc",
    );
    const [cookie] = response.headers.getSetCookie();
    expect(cookie).toMatch(/^opened_from_ios_app=1; Path=\//);
    // An expiry would keep billing hidden after the browser is closed.
    expect(cookie).not.toMatch(/Expires|Max-Age/i);
  });

  it.each(["/dashboard", "/dashboard?source=newsletter"])(
    "leaves %s alone",
    async (path) => {
      const response = await open(path);

      expect(response.headers.get("location")).toBeNull();
      expect(response.headers.getSetCookie()).toHaveLength(0);
    },
  );
});

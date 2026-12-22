// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";

function refreshSentHeaders(): () => Headers {
  const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(
    async () => new Response("{}", { status: 401 }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return () => new Headers(fetchMock.mock.calls[0][1]?.headers);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("proxy, refreshing a session", () => {
  it("sends the client's address on to the backend", async () => {
    const sent = refreshSentHeaders();

    await proxy(
      new NextRequest("https://www.hiday.io/dashboard", {
        headers: {
          cookie: "refresh_token=token",
          "x-forwarded-for": "203.0.113.7",
        },
      }),
    );

    expect(sent().get("x-forwarded-for")).toBe("203.0.113.7");
    expect(sent().get("cookie")).toBe("refresh_token=token");
  });

  it("sends no address when it was given none", async () => {
    const sent = refreshSentHeaders();

    await proxy(
      new NextRequest("https://www.hiday.io/dashboard", {
        headers: { cookie: "refresh_token=token" },
      }),
    );

    expect(sent().has("x-forwarded-for")).toBe(false);
  });
});

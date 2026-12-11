import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppsUrlsReportData } from "@/hooks/useAppsUrlsReportData";

const ORGANISATION_ID = "org-1";

const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
  const url = String(input);
  const body = url.includes("/reports/apps-urls")
    ? []
    : { date: "2026-12-01", totalSecondsSpent: 0, totalActiveMs: 0, buckets: [] };
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
});

function requestedUrls(): string[] {
  return fetchMock.mock.calls.map(([input]) => String(input));
}

/** The All tab for the whole team over 1-7 Dec, with the given team and member filters. */
async function loadWeek(filters: { memberIds?: string[]; teamIds?: string[] } = {}) {
  const query = { from: "2026-12-01", to: "2026-12-07", scope: "all" as const, memberIds: filters.memberIds ?? [], teamIds: filters.teamIds ?? [] };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
  const { result } = renderHook(() => useAppsUrlsReportData(ORGANISATION_ID, query, true), { wrapper });
  await waitFor(() => expect(result.current.isLoading).toBe(false));
  return result;
}

beforeEach(() => {
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("useAppsUrlsReportData on the All tab", () => {
  it("loads the whole team's week in one request for the whole team and range", async () => {
    await loadWeek();

    const urls = requestedUrls();
    expect(urls.filter((url) => url.includes("/app-events/summary") || url.includes("/url-sessions/day"))).toEqual([]);
    expect(urls.filter((url) => url.includes(`/organisations/${ORGANISATION_ID}/reports/apps-urls`))).toHaveLength(1);
  });

  it("sends the team and member filters to the server", async () => {
    await loadWeek({ teamIds: ["team-a"], memberIds: ["m3"] });

    const report = requestedUrls().find((url) => url.includes("/reports/apps-urls"));
    expect(report).toBeDefined();
    const params = new URL(report!, "http://localhost").searchParams;
    expect(params.get("from")).toBe("2026-12-01");
    expect(params.get("to")).toBe("2026-12-07");
    expect(params.getAll("teamIds")).toEqual(["team-a"]);
    expect(params.getAll("memberIds")).toEqual(["m3"]);
  });
});

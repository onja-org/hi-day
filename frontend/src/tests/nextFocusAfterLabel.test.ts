import { describe, expect, it } from "vitest";
import { nextFocusAfterLabel } from "@/lib/nextFocusAfterLabel";
import type { WorkUsageItem } from "@/types/workClassification";

const item = (name: string, kind: WorkUsageItem["kind"] = "site"): WorkUsageItem => ({
  kind,
  name,
  secondsSpent: 60,
  label: "unclassified",
  firstSeenAt: null,
});

const SHOWN = [item("a.com"), item("b.com"), item("c.com")];

describe("nextFocusAfterLabel", () => {
  it("moves to the item below, which takes the labelled one's place", () => {
    expect(nextFocusAfterLabel(SHOWN, item("a.com"))?.name).toBe("b.com");
  });

  it("moves to the item above when the last one is labelled", () => {
    expect(nextFocusAfterLabel(SHOWN, item("c.com"))?.name).toBe("b.com");
  });

  it("has nowhere to go when it was the only one", () => {
    expect(nextFocusAfterLabel([item("a.com")], item("a.com"))).toBeNull();
  });

  it("tells an app from a website with the same name", () => {
    const shown = [item("Notion", "app"), item("Notion", "site"), item("x.com")];
    expect(nextFocusAfterLabel(shown, item("Notion", "site"))?.name).toBe("x.com");
  });
});

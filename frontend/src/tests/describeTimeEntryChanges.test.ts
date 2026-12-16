import { describe, expect, it } from "vitest";
import { describeTimeEntryChanges } from "@/lib/describeTimeEntryChanges";
import type { TimeEntrySnapshot } from "@/lib/describeTimeEntryChanges";

const ZONE = "UTC";

function makeSnapshot(overrides: Partial<TimeEntrySnapshot> = {}): TimeEntrySnapshot {
  return {
    projectName: "Website",
    taskName: null,
    startedAt: "2026-01-05T09:00:00.000Z",
    endedAt: "2026-01-05T10:00:00.000Z",
    ...overrides,
  };
}

describe("describeTimeEntryChanges", () => {
  it("returns nothing when the edit changes nothing", () => {
    expect(describeTimeEntryChanges(makeSnapshot(), makeSnapshot(), ZONE)).toEqual([]);
  });

  it("reports only the fields that actually differ", () => {
    const changes = describeTimeEntryChanges(
      makeSnapshot(),
      makeSnapshot({ endedAt: "2026-01-05T11:00:00.000Z" }),
      ZONE,
    );

    expect(changes).toHaveLength(1);
    expect(changes[0].label).toBe("End");
  });

  it("keeps the form's field order when several change at once", () => {
    const changes = describeTimeEntryChanges(
      makeSnapshot(),
      makeSnapshot({
        projectName: "Mobile app",
        taskName: "Onboarding",
        startedAt: "2026-01-05T08:30:00.000Z",
        endedAt: "2026-01-05T11:00:00.000Z",
      }),
      ZONE,
    );

    expect(changes.map((change) => change.label)).toEqual([
      "Project",
      "Task",
      "Start",
      "End",
    ]);
  });

  it("names the absent task rather than showing a blank", () => {
    const [change] = describeTimeEntryChanges(
      makeSnapshot({ taskName: "Onboarding" }),
      makeSnapshot({ taskName: null }),
      ZONE,
    );

    expect(change).toMatchObject({ label: "Task", from: "Onboarding", to: "No task" });
  });

  // The same moment spelled two ways must not read as a change.
  it("compares times as instants, not as strings", () => {
    const changes = describeTimeEntryChanges(
      makeSnapshot({ startedAt: "2026-01-05T09:00:00.000Z" }),
      makeSnapshot({ startedAt: "2026-01-05T09:00:00Z" }),
      ZONE,
    );

    expect(changes).toEqual([]);
  });

  // A paused entry has no end until the edit sets one.
  it("names an absent end rather than leaving the change half blank", () => {
    const [change] = describeTimeEntryChanges(
      makeSnapshot({ endedAt: "" }),
      makeSnapshot({ endedAt: "2026-01-05T11:00:00.000Z" }),
      ZONE,
    );

    expect(change).toMatchObject({ label: "End", from: "not set" });
  });

  it("falls back to the raw value when a time cannot be parsed", () => {
    const changes = describeTimeEntryChanges(
      makeSnapshot(),
      makeSnapshot({ endedAt: "not-a-date" }),
      ZONE,
    );

    expect(changes).toHaveLength(1);
    expect(changes[0].to).toBe("not-a-date");
  });

  it("reads a cleared end as not set rather than as a blank", () => {
    const [change] = describeTimeEntryChanges(
      makeSnapshot(),
      makeSnapshot({ endedAt: "" }),
      ZONE,
    );

    expect(change.to).toBe("not set");
  });

  // The ticket's case: the summary must show the timesheet's clock, the
  // one the rows and the form use, not the viewer's own.
  it("shows the times on the given zone's clock", () => {
    const [change] = describeTimeEntryChanges(
      makeSnapshot({ startedAt: "2026-12-07T06:00:00.000Z" }),
      makeSnapshot({ startedAt: "2026-12-07T07:00:00.000Z" }),
      "Africa/Nairobi",
    );

    expect(change.from).toContain("9:00");
    expect(change.to).toContain("10:00");
  });
});

import { describe, expect, it } from "vitest";
import { mergeRepeatedFirstCells } from "@/lib/mergeRepeatedFirstCells";

describe("mergeRepeatedFirstCells", () => {
  it("writes each date once across that day's rows, keeping every other cell on its own row", () => {
    expect(
      mergeRepeatedFirstCells([
        ["11/8/2026", "Annah", "01:00"],
        ["11/8/2026", "Rinon", "00:30"],
        ["11/7/2026", "Annah", "00:45"],
      ]),
    ).toEqual([
      [{ content: "11/8/2026", rowSpan: 2 }, "Annah", "01:00"],
      ["Rinon", "00:30"],
      [{ content: "11/7/2026", rowSpan: 1 }, "Annah", "00:45"],
    ]);
  });

  it("merges only neighbours, so a date that comes back later starts its own cell", () => {
    const merged = mergeRepeatedFirstCells([
      ["11/8/2026", "Annah"],
      ["11/7/2026", "Rinon"],
      ["11/8/2026", "Rinon"],
    ]);

    expect(merged.map((row) => row[0])).toEqual([
      { content: "11/8/2026", rowSpan: 1 },
      { content: "11/7/2026", rowSpan: 1 },
      { content: "11/8/2026", rowSpan: 1 },
    ]);
  });

  it("returns no rows for no rows", () => {
    expect(mergeRepeatedFirstCells([])).toEqual([]);
  });
});

import { describe, expect, it } from "vitest";
import { pdfColumnWidths } from "@/lib/pdfColumnWidths";

describe("pdfColumnWidths", () => {
  it("keys each fixed width by its column's position", () => {
    expect(
      pdfColumnWidths([
        { key: "date", header: "Date" },
        { key: "member", header: "Member", pdfWidth: 45 },
        { key: "total", header: "Total" },
      ]),
    ).toEqual({ 1: 45 });
  });

  it("returns nothing when no column has a fixed width", () => {
    expect(pdfColumnWidths([{ key: "date", header: "Date" }])).toEqual({});
  });
});

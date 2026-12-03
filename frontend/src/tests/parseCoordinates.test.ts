import { describe, expect, it } from "vitest";
import { parseCoordinates } from "@/lib/parseCoordinates";

describe("parseCoordinates", () => {
  it.each([
    ["-18.91368, 47.53613", { latitude: -18.91368, longitude: 47.53613 }],
    ["-18.91368,47.53613", { latitude: -18.91368, longitude: 47.53613 }],
    ["  51.5 -0.12 ", { latitude: 51.5, longitude: -0.12 }],
    ["(40.7128, -74.006)", { latitude: 40.7128, longitude: -74.006 }],
  ])("reads %s", (text, expected) => {
    expect(parseCoordinates(text)).toEqual(expected);
  });

  it.each([
    [""],
    ["Antananarivo"],
    ["-18.9"],
    ["1, 2, 3"],
    ["91, 0"],
    ["0, 181"],
    ["north, east"],
  ])("refuses %j", (text) => {
    expect(parseCoordinates(text)).toBeNull();
  });
});

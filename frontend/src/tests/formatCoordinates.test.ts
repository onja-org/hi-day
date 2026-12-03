import { describe, expect, it } from "vitest";
import { formatCoordinates } from "@/lib/formatCoordinates";

describe("formatCoordinates", () => {
  it("rounds to five decimals, about a metre", () => {
    expect(formatCoordinates({ latitude: -18.913684, longitude: 47.5 })).toBe(
      "-18.91368, 47.50000",
    );
  });
});

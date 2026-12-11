import { describe, expect, it } from "vitest";
import { appsUrlsRangeError } from "@/lib/appsUrlsRangeError";

describe("appsUrlsRangeError", () => {
  it("allows a week and a full 31-day month", () => {
    expect(appsUrlsRangeError(7)).toBeNull();
    expect(appsUrlsRangeError(31)).toBeNull();
  });

  it("asks for 31 days or fewer beyond that, saying exactly what will work", () => {
    expect(appsUrlsRangeError(32)).toBe("Choose a date range of 31 days or fewer.");
  });
});

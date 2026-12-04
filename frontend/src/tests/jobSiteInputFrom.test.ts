import { describe, expect, it } from "vitest";
import { jobSiteInputFrom } from "@/lib/jobSiteInputFrom";

describe("jobSiteInputFrom", () => {
  const draft = { name: " Office ", position: "-18.9, 47.5", radius: "150" };

  it("turns a filled-in form into a job site", () => {
    expect(jobSiteInputFrom(draft)).toEqual({
      ok: true,
      input: {
        name: "Office",
        latitude: -18.9,
        longitude: 47.5,
        radiusMeters: 150,
      },
    });
  });

  it("asks for a name", () => {
    expect(jobSiteInputFrom({ ...draft, name: "  " })).toMatchObject({
      ok: false,
      message: expect.stringContaining("name"),
    });
  });

  it("asks for a position it can read", () => {
    expect(jobSiteInputFrom({ ...draft, position: "the office" })).toMatchObject(
      { ok: false, message: expect.stringContaining("latitude, longitude") },
    );
  });

  it.each(["49", "5001", "12.5", ""])(
    "refuses a radius of %j",
    (radius) => {
      expect(jobSiteInputFrom({ ...draft, radius })).toMatchObject({
        ok: false,
        message: expect.stringContaining("radius"),
      });
    },
  );
});

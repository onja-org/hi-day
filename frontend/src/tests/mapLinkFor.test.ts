import { describe, expect, it } from "vitest";
import { mapLinkFor } from "@/lib/mapLinkFor";

describe("mapLinkFor", () => {
  it("marks the position on OpenStreetMap", () => {
    expect(mapLinkFor({ latitude: -18.9, longitude: 47.5 })).toBe(
      "https://www.openstreetmap.org/?mlat=-18.9&mlon=47.5#map=17/-18.9/47.5",
    );
  });
});

import { describe, expect, it } from "vitest";
import { fittingSpan } from "@/app/(app)/repeaters/[id]/location-map";
import { distanceBetween, distanceText, offsetOf, withinReach } from "@/lib/geo";
import { linkStrength, snrText, STRENGTH_STYLE } from "@/lib/snr";

describe("the location map", () => {
  it("measures neighbors in meters east and north", () => {
    const o = offsetOf({ lat: 0, lon: 0 }, { lat: 0.01, lon: 0.01 });
    expect(o.north).toBeCloseTo(1105.4, 0);
    expect(o.east).toBeCloseTo(1113.2, 0);
    // A degree of longitude shrinks toward the poles.
    expect(offsetOf({ lat: 60, lon: 0 }, { lat: 60, lon: 0.01 }).east).toBeCloseTo(556.6, 0);
  });
  it("starts zoomed to fit every neighbor within reach, at 500 m or wider", () => {
    expect(fittingSpan([])).toBe(2_000);
    expect(fittingSpan([{ east: 10, north: 0 }])).toBe(500);
    expect(fittingSpan([{ east: 3_000, north: 0 }])).toBe(10_000);
    expect(fittingSpan([{ east: 0, north: 3_000 }])).toBe(10_000);
    // A neighbor too far for the widest view does not set the zoom.
    expect(fittingSpan([{ east: 9e6, north: 0 }])).toBe(2_000);
    expect(
      fittingSpan([
        { east: 9e6, north: 0 },
        { east: 800, north: 0 },
      ]),
    ).toBe(2_000);
  });
  it("frames nodes within reach, and not one with a wrong position", () => {
    const here = { lat: 29.99, lon: -97.87 };
    expect(withinReach(here, { lat: 31.08, lon: -97.79 })).toBe(true);
    expect(withinReach(here, { lat: 0.01, lon: 0.01 })).toBe(false);
  });
  it("measures the same distance from either end, however far", () => {
    const sf = { lat: 37.77, lon: -122.42 };
    const austin = { lat: 30.27, lon: -97.74 };
    expect(distanceBetween(sf, austin)).toBeCloseTo(distanceBetween(austin, sf), 6);
    expect(distanceBetween(sf, austin) / 1000).toBeCloseTo(2_413, -1);
    expect(distanceBetween(sf, { lat: 37.78, lon: -122.42 })).toBeCloseTo(1_112, 0);
  });
  it("writes distances to a sensible precision", () => {
    expect(distanceText(240, "metric")).toBe("240 m");
    expect(distanceText(2_345, "metric")).toBe("2.3 km");
    expect(distanceText(23_450, "metric")).toBe("23 km");
  });
  it("writes them in feet and miles for a viewer on imperial units", () => {
    expect(distanceText(240, "imperial")).toBe("787 ft");
    expect(distanceText(804, "imperial")).toBe("2638 ft");
    expect(distanceText(804.672, "imperial")).toBe("0.5 mi");
    expect(distanceText(2_345, "imperial")).toBe("1.5 mi");
    expect(distanceText(16_093.44, "imperial")).toBe("10 mi");
    expect(distanceText(23_450, "imperial")).toBe("15 mi");
  });
});

describe("link strength", () => {
  it("grades a neighbor's SNR as strong, fair or weak, each drawn its own way", () => {
    expect([12, 5, 4.75, 0, -5, -5.25, -8.75].map(linkStrength)).toEqual([
      "strong",
      "strong",
      "fair",
      "fair",
      "fair",
      "weak",
      "weak",
    ]);
    // Told apart without color too.
    expect(new Set(Object.values(STRENGTH_STYLE).map((s) => s.dash ?? "solid")).size).toBe(3);
    expect([snrText(11), snrText(-1.75), snrText(0), snrText(2.5)]).toEqual([
      "+11 dB",
      "-1.75 dB",
      "0 dB",
      "+2.5 dB",
    ]);
  });
});

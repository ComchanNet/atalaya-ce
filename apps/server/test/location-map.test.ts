import { describe, expect, it } from "vitest";
import {
  distanceBetween,
  distanceText,
  fittingSpan,
  offsetOf,
} from "@/app/(app)/repeaters/[id]/location-map";

describe("the location map", () => {
  it("measures neighbours in metres east and north", () => {
    const o = offsetOf({ lat: 0, lon: 0 }, { lat: 0.01, lon: 0.01 });
    expect(o.north).toBeCloseTo(1105.4, 0);
    expect(o.east).toBeCloseTo(1113.2, 0);
    // A degree of longitude shrinks toward the poles.
    expect(offsetOf({ lat: 60, lon: 0 }, { lat: 60, lon: 0.01 }).east).toBeCloseTo(556.6, 0);
  });
  it("starts zoomed to fit every neighbour within reach, at 500 m or wider", () => {
    expect(fittingSpan([])).toBe(2_000);
    expect(fittingSpan([{ east: 10, north: 0 }])).toBe(500);
    expect(fittingSpan([{ east: 3_000, north: 0 }])).toBe(10_000);
    expect(fittingSpan([{ east: 0, north: 3_000 }])).toBe(10_000);
    // A neighbour too far for the widest view does not set the zoom.
    expect(fittingSpan([{ east: 9e6, north: 0 }])).toBe(2_000);
    expect(
      fittingSpan([
        { east: 9e6, north: 0 },
        { east: 800, north: 0 },
      ]),
    ).toBe(2_000);
  });
  it("measures the same distance from either end, however far", () => {
    const sf = { lat: 37.77, lon: -122.42 };
    const austin = { lat: 30.27, lon: -97.74 };
    expect(distanceBetween(sf, austin)).toBeCloseTo(distanceBetween(austin, sf), 6);
    expect(distanceBetween(sf, austin) / 1000).toBeCloseTo(2_413, -1);
    expect(distanceBetween(sf, { lat: 37.78, lon: -122.42 })).toBeCloseTo(1_112, 0);
  });
  it("writes distances to a sensible precision", () => {
    expect(distanceText(240)).toBe("240 m");
    expect(distanceText(2_345)).toBe("2.3 km");
    expect(distanceText(23_450)).toBe("23 km");
  });
});

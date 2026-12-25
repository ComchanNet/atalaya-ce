import { describe, expect, it } from "vitest";
import { chosenPoint, pointOf } from "@/lib/map-point";
import { isTileUrl, mapTiles, OSM_ATTRIBUTION, OSM_TILE_URL, tileSource } from "@/lib/map-tiles";
import { formatMeasure, KM_PER_MILE } from "@/lib/units";

describe("map points", () => {
  it("takes stored and typed coordinates", () => {
    expect(pointOf(33.00007, -97.22893)).toEqual({ lat: 33.00007, lon: -97.22893 });
    expect(pointOf(" 33.5 ", "0")).toEqual({ lat: 33.5, lon: 0 });
  });

  it("takes 0, 0, blanks and what is off the map as not set", () => {
    for (const [lat, lon] of [
      [0, 0],
      ["0", "0.0"],
      ["", ""],
      ["33", ""],
      [undefined, -97],
      [null, null],
      ["north", 1],
      [91, 0],
      [0, 181],
    ])
      expect(pointOf(lat, lon)).toBeNull();
  });

  it("rounds a chosen spot to about a meter, and brings the longitude into range", () => {
    expect(chosenPoint(33.000071234, -97.228934567)).toEqual({ lat: 33.00007, lon: -97.22893 });
    expect(chosenPoint(10, 190)).toEqual({ lat: 10, lon: -170 });
    expect(chosenPoint(10, -190.5)).toEqual({ lat: 10, lon: 169.5 });
    expect(Object.is(chosenPoint(-0.000001, 0).lat, 0)).toBe(true);
  });

  it("gives the privacy distance in the viewer's units", () => {
    expect(formatMeasure("distance", 0.5 * KM_PER_MILE, "imperial")).toBe("0.5 mi");
    expect(formatMeasure("distance", 0.5 * KM_PER_MILE, "metric")).toBe("0.8 km");
  });
});

describe("map images", () => {
  it("come from OpenStreetMap unless configured, or turned off", () => {
    expect(mapTiles(undefined, undefined)).toEqual({ url: OSM_TILE_URL, attribution: OSM_ATTRIBUTION });
    expect(mapTiles("none", undefined)).toBeNull();
    expect(mapTiles("https://t.example.org/{z}/{x}/{y}.png", "Example")).toEqual({
      url: "https://t.example.org/{z}/{x}/{y}.png",
      attribution: "Example",
    });
  });

  it("need an address with a place for z, x and y, whose host the CSP can name", () => {
    expect(isTileUrl("https://t.example.org/{z}/{x}/{y}.png")).toBe(true);
    expect(isTileUrl("https://t.example.org/{z}/{x}.png")).toBe(false);
    expect(isTileUrl("javascript:{z}{x}{y}")).toBe(false);
    expect(tileSource("https://{s}.example.org:8443/{z}/{x}/{y}.png")).toBe("https://*.example.org:8443");
  });
});

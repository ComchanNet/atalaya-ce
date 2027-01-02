// Distances and directions between coordinates, for the maps and the neighbor list. Worked out in
// meters; the viewer's unit system decides how they are written.
import type { UnitSystem } from "@/lib/units";

const METRES_PER_FOOT = 0.3048;
const METRES_PER_MILE = 1_609.344;

/** Meters east and north of `from`: flat-earth, which is close enough across a property. */
export function offsetOf(from: { lat: number; lon: number }, to: { lat: number; lon: number }) {
  const east = (to.lon - from.lon) * 111_320 * Math.cos((from.lat * Math.PI) / 180);
  const north = (to.lat - from.lat) * 110_540;
  return { east, north };
}

/** Great-circle distance in meters: the same from either end, at any range. */
export function distanceBetween(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** A distance in meters as the viewer should see it: m and km, or ft (under half a mile) and mi. */
export function distanceText(m: number, units: UnitSystem): string {
  if (units === "imperial") {
    const feet = Math.round(m / METRES_PER_FOOT);
    if (feet < 2_640) return `${feet} ft`;
    const miles = m / METRES_PER_MILE;
    return `${miles.toFixed(miles < 9.95 ? 1 : 0)} mi`;
  }
  return m < 1_000 ? `${Math.round(m)} m` : `${(m / 1_000).toFixed(m < 10_000 ? 1 : 0)} km`;
}

const COMPASS = ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"];
export function direction(east: number, north: number): string {
  const deg = ((Math.atan2(east, north) * 180) / Math.PI + 360) % 360;
  return COMPASS[Math.round(deg / 45) % 8]!;
}

/** Farther than this from a repeater, a node does not set how far out its map opens. */
const REACH_M = 250_000;

/** Whether a node is near enough to frame on a repeater's map; one with a wrong position is not. */
export function withinReach(a: { lat: number; lon: number }, b: { lat: number; lon: number }): boolean {
  return distanceBetween(a, b) <= REACH_M;
}

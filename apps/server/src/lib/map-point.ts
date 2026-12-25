// A place on the map. Pure, so the server and the browser agree on what counts as one.
export interface Point {
  lat: number;
  lon: number;
}

/** The place two coordinates name, as stored or typed. Null when they name none, or 0, 0: not set. */
export function pointOf(lat: unknown, lon: unknown): Point | null {
  const [y, x] = [lat, lon].map((v) =>
    v === undefined || v === null || String(v).trim() === "" ? Number.NaN : Number(v),
  ) as [number, number];
  if (!Number.isFinite(y) || !Number.isFinite(x)) return null;
  if (y === 0 && x === 0) return null;
  if (Math.abs(y) > 90 || Math.abs(x) > 180) return null;
  return { lat: y, lon: x };
}

/**
 * A spot chosen on a map, to about a meter: more decimals would claim more than a hand can aim, and
 * a repeater reads this many back exactly. The map repeats sideways, so the longitude is brought back
 * into range.
 */
export function chosenPoint(lat: number, lon: number): Point {
  const round = (n: number) => Number(n.toFixed(5)) || 0; // never -0
  return { lat: round(lat), lon: round(((((lon + 180) % 360) + 360) % 360) - 180) };
}

// The map images under the neighbor map and of the location picker. OpenStreetMap's own tiles by
// default; an operator can point at another provider, or turn them off. Pure: the proxy (for the
// CSP), the environment check and the pages share it.

export interface MapTiles {
  /** A tile address with {z}, {x} and {y}. */
  url: string;
  /** HTML shown in the map's corner, as the tiles' license asks. */
  attribution: string;
}

export const OSM_TILE_URL = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
export const OSM_ATTRIBUTION =
  '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a> contributors';

/** Whether `url` is a tile address a browser can load: http(s), with a place for z, x and y. */
export function isTileUrl(url: string): boolean {
  return ["{z}", "{x}", "{y}"].every((p) => url.includes(p)) && tileSource(url) !== null;
}

/** The host tiles come from, as a CSP source; `{s}` subdomains become a wildcard. */
export function tileSource(url: string): string | null {
  return /^(https?:\/\/(?:\{s\}\.)?[a-z0-9.-]+(?::\d+)?)\//i.exec(url)?.[1]?.replace("{s}", "*") ?? null;
}

/** The tiles to use, from MAP_TILE_URL and MAP_TILE_ATTRIBUTION; null when turned off with "none". */
export function mapTiles(url: string | undefined, attribution: string | undefined): MapTiles | null {
  if (url === "none") return null;
  return { url: url || OSM_TILE_URL, attribution: attribution || OSM_ATTRIBUTION };
}

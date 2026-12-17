// Firmware versions as the radios report them ("v1.9.1-6cd8bde (Build: 03-Oct-2025)").

export type Version = readonly [number, number, number];

/** Finds the first `major.minor[.patch]` in a version string. */
export function parseVersion(text: string | null | undefined): Version | null {
  const m = text?.match(/(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
}

export function formatVersion(v: Version): string {
  return `${v[0]}.${v[1]}.${v[2]}`;
}

/** Negative if a < b, zero if equal, positive if a > b. */
export function compareVersions(a: Version | string, b: Version | string): number {
  const x = typeof a === "string" ? parseVersion(a) : a;
  const y = typeof b === "string" ? parseVersion(b) : b;
  if (!x || !y) throw new Error(`not a version: ${String(x ? b : a)}`);
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

export type FirmwareCheck =
  | { ok: true; version: string | null; warning?: string }
  | { ok: false; version: string | null; message: string };

/**
 * Checks a reported version against a supported range. Versions newer than `knownMax` (the newest
 * one the driver was written for) are allowed with a warning; unknown versions only with `allowUnknown`.
 */
export function checkVersion(
  reported: string | null | undefined,
  range: { min: string; knownMax: string; product: string; allowUnknown?: boolean },
): FirmwareCheck {
  const v = parseVersion(reported);
  if (!v) {
    return range.allowUnknown
      ? { ok: true, version: null, warning: `Could not read the ${range.product} firmware version.` }
      : {
          ok: false,
          version: null,
          message: `Could not read the ${range.product} firmware version. Atalaya needs v${range.min} or later.`,
        };
  }
  const version = formatVersion(v);
  if (compareVersions(v, range.min) < 0) {
    return {
      ok: false,
      version,
      message: `${capitalize(range.product)} firmware v${version} is too old. Upgrade it to v${range.min} or later.`,
    };
  }
  if (compareVersions(v, range.knownMax) > 0) {
    return {
      ok: true,
      version,
      warning: `${capitalize(range.product)} firmware v${version} is newer than v${range.knownMax}, the newest version this release knows. Some settings may not read correctly.`,
    };
  }
  return { ok: true, version };
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

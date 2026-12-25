// Units of measure. Values are stored in metric; a user's unit system decides how they are shown.
// Radio and electrical units (dBm, dB, V, MHz) are the same in both systems and are not listed.
// Pure, so it runs on the server (charts) and in the browser alike.

import { digitsIn, type Digits } from "./locale";

export const UNIT_SYSTEMS = ["metric", "imperial"] as const;
export type UnitSystem = (typeof UNIT_SYSTEMS)[number];

/** Existing accounts, and anyone not signed in, see metric. */
export const DEFAULT_UNITS: UnitSystem = "metric";

interface Unit {
  /** Appended to the number, with its leading space: " °C". */
  suffix: string;
  /** From the stored metric value. */
  convert: (metric: number) => number;
}

export const KM_PER_MILE = 1.609344;

/** Each quantity, stored in its metric unit, as shown in each system. */
export const QUANTITIES = {
  temperature: {
    metric: { suffix: " °C", convert: (c) => c },
    imperial: { suffix: " °F", convert: (c) => (c * 9) / 5 + 32 },
  },
  /** Stored in kilometers. */
  distance: {
    metric: { suffix: " km", convert: (km) => km },
    imperial: { suffix: " mi", convert: (km) => km / KM_PER_MILE },
  },
} satisfies Record<string, Record<UnitSystem, Unit>>;

export type Quantity = keyof typeof QUANTITIES;

export function unitOf(quantity: Quantity, system: UnitSystem): Unit {
  return QUANTITIES[quantity][system];
}

/** A stored metric value as the user should see it, e.g. 21.5 → "70.7 °F". */
export function formatMeasure(
  quantity: Quantity,
  metric: number | null | undefined,
  system: UnitSystem,
  decimals = 1,
  digits: Digits = digitsIn("en"),
): string {
  if (metric === null || metric === undefined || !Number.isFinite(metric)) return "—";
  const unit = unitOf(quantity, system);
  return `${digits(unit.convert(metric), decimals)}${unit.suffix}`;
}

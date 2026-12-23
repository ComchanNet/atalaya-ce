// What a repeater runs on, and the charge its voltage suggests. Shared by the server and the page.

export const BATTERY_TYPES = ["li_ion", "lifepo4", "none"] as const;
export type BatteryType = (typeof BATTERY_TYPES)[number];

export const batteryLabel: Record<BatteryType, string> = {
  li_ion: "Lithium-ion or LiPo",
  lifepo4: "LiFePO4",
  none: "No battery (external power)",
};

/** Resting voltage of one cell to its approximate charge. */
const CURVES: Record<Exclude<BatteryType, "none">, [volts: number, percent: number][]> = {
  li_ion: [
    [3.0, 0],
    [3.3, 5],
    [3.5, 10],
    [3.6, 20],
    [3.7, 40],
    [3.8, 60],
    [3.9, 75],
    [4.0, 85],
    [4.1, 95],
    [4.2, 100],
  ],
  // Nearly flat from 3.2 to 3.35 V, so the middle is a rough guess. What matters is the lower knee:
  // the alert (20%) starts at 3.15 V and ends (25%) at 3.2 V, well under a pack at rest.
  lifepo4: [
    [2.5, 0],
    [3.0, 10],
    [3.15, 20],
    [3.2, 25],
    [3.25, 40],
    [3.3, 65],
    [3.35, 90],
    [3.4, 100],
  ],
};

/** Estimated charge of a single-cell battery from its voltage; null when it has none or is unread. */
export function batteryPercent(mv: number | null | undefined, type: BatteryType = "li_ion"): number | null {
  if (type === "none" || mv === null || mv === undefined || mv <= 0) return null;
  const curve = CURVES[type];
  const v = mv / 1000;
  if (v <= curve[0]![0]) return 0;
  for (let i = 1; i < curve.length; i++) {
    const [v1, p1] = curve[i]!;
    const [v0, p0] = curve[i - 1]!;
    if (v <= v1) return Math.round(p0 + ((v - v0) / (v1 - v0)) * (p1 - p0));
  }
  return 100;
}

export const LOW_BATTERY_PERCENT = 20;

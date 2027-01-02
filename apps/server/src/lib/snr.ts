// How strong a link is, from the SNR (dB) a repeater heard it at. LoRa decodes well below 0 dB,
// so "weak" is a link that works but has little margin left. The map and the list share these.

export type LinkStrength = "strong" | "fair" | "weak";

/** At or above: strong. Below WEAK_BELOW_DB: weak. Fair in between. */
export const STRONG_FROM_DB = 5;
export const WEAK_BELOW_DB = -5;

export function linkStrength(snr: number): LinkStrength {
  if (snr >= STRONG_FROM_DB) return "strong";
  if (snr < WEAK_BELOW_DB) return "weak";
  return "fair";
}

export const STRENGTH_LABEL: Record<LinkStrength, string> = { strong: "Strong", fair: "Fair", weak: "Weak" };

/** Color and line style, so the strength does not rest on color alone. */
export const STRENGTH_STYLE: Record<
  LinkStrength,
  { color: string; dash?: string; badge: "success" | "warning" | "destructive" }
> = {
  strong: { color: "var(--color-success)", badge: "success" },
  fair: { color: "var(--color-warning)", dash: "6 3", badge: "warning" },
  weak: { color: "var(--color-destructive)", dash: "2 3", badge: "destructive" },
};

export function snrText(snr: number): string {
  return `${snr > 0 ? "+" : ""}${Number.isInteger(snr) ? snr : snr.toFixed(2).replace(/0$/, "")} dB`;
}

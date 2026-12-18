const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" });

export function timeAgo(date: Date | null | undefined, now = Date.now()): string {
  if (!date) return "never";
  const s = Math.round((date.getTime() - now) / 1000);
  const abs = Math.abs(s);
  if (abs < 45) return "just now";
  if (abs < 3600) return rtf.format(Math.round(s / 60), "minute");
  if (abs < 86400) return rtf.format(Math.round(s / 3600), "hour");
  return rtf.format(Math.round(s / 86400), "day");
}

export const shortKey = (key: string | null | undefined) =>
  key ? `${key.slice(0, 8)}…${key.slice(-4)}` : "—";

/**
 * A number only as precise as its field's step: a repeater reports 910.5250244 (a float32) for a
 * frequency set to 910.525, and the field's step of 0.001 says three decimals are meaningful.
 */
export function atStep(value: number, step: number | undefined): string {
  if (!Number.isFinite(value) || !step || step <= 0) return String(value);
  const decimals = Math.min(10, Math.max(0, Math.ceil(-Math.log10(step) - 1e-9)));
  return String(Number(value.toFixed(decimals)));
}

// The viewer's time zone. The browser names it in a cookie (see TimeZoneSync); the server formats
// times in it. Until the cookie is set, times are shown in UTC.

/** Cookie holding the browser's IANA time zone, e.g. "America/Chicago". */
export const TIME_ZONE_COOKIE = "atalaya-tz";

export const DEFAULT_TIME_ZONE = "UTC";

/** An IANA zone name this runtime knows. */
export function isTimeZone(value: string | undefined | null): value is string {
  if (!value || !/^[A-Za-z0-9/_+-]{1,64}$/.test(value)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const wallFormats = new Map<string, Intl.DateTimeFormat>();

/** The date and time on a zone's clock, as numbers-as-text. */
function wallClock(date: Date, timeZone: string): Record<string, string> {
  let fmt = wallFormats.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    wallFormats.set(timeZone, fmt);
  }
  return Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
}

/** The zone's offset from UTC at that moment, in minutes: -360 for Chicago in winter. */
export function offsetMinutes(date: Date, timeZone: string): number {
  const p = wallClock(date, timeZone);
  const wall = Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!, +p.second!);
  return Math.round((wall - Math.floor(date.getTime() / 1000) * 1000) / 60_000);
}

/** "+05:30", "-06:00". */
export function offsetText(minutes: number): string {
  const abs = Math.abs(minutes);
  const hh = String(Math.floor(abs / 60)).padStart(2, "0");
  const mm = String(abs % 60).padStart(2, "0");
  return `${minutes < 0 ? "-" : "+"}${hh}:${mm}`;
}

/**
 * ISO 8601 on the zone's clock with its offset, e.g. "2026-12-19T18:08:35.000-06:00": the same
 * moment as toISOString(), which is what UTC gives.
 */
export function isoInZone(date: Date, timeZone: string): string {
  if (timeZone === "UTC") return date.toISOString();
  const p = wallClock(date, timeZone);
  const ms = String(date.getUTCMilliseconds()).padStart(3, "0");
  const local = `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}.${ms}`;
  return local + offsetText(offsetMinutes(date, timeZone));
}

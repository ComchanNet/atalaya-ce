// The time zone times are shown and exported in: the one the user picked in Profile & account,
// else the browser's (from its cookie, see TimeZoneSync), else UTC.
import { users, type Database } from "@atalaya/db";
import { eq } from "drizzle-orm";
import { cookies } from "next/headers";
import { cache } from "react";
import { DEFAULT_TIME_ZONE, isTimeZone, offsetMinutes, offsetText, TIME_ZONE_COOKIE } from "@/lib/time-zone";
import { getSession } from "@/server/auth/session";
import { db } from "@/server/db";
import { viewerLocale } from "@/server/locale";

/** The zone the user picked, or null to follow the browser. */
export async function timeZoneOf(database: Database, userId: string): Promise<string | null> {
  const [row] = await database
    .select({ timeZone: users.timeZone })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return isTimeZone(row?.timeZone) ? row.timeZone : null;
}

export async function setTimeZone(
  database: Database,
  userId: string,
  timeZone: string | null,
): Promise<void> {
  await database.update(users).set({ timeZone }).where(eq(users.id, userId));
}

/** The browser's zone, from the cookie it set; null before it has. */
export async function browserTimeZone(): Promise<string | null> {
  const value = (await cookies()).get(TIME_ZONE_COOKIE)?.value;
  return isTimeZone(value) ? value : null;
}

/** The zone for this request: the user's choice, else the browser's, else UTC. */
export const viewerTimeZone = cache(async (): Promise<string> => {
  const session = await getSession();
  const chosen = session ? await timeZoneOf(db(), session.user.id) : null;
  return chosen ?? (await browserTimeZone()) ?? DEFAULT_TIME_ZONE;
});

/** A formatter for times on the viewer's clock, written as their locale does. */
export async function viewerTimeFormat(options: Intl.DateTimeFormatOptions): Promise<Intl.DateTimeFormat> {
  const [locale, timeZone] = await Promise.all([viewerLocale(), viewerTimeZone()]);
  return new Intl.DateTimeFormat(locale, { ...options, timeZone });
}

export interface ZoneOption {
  value: string;
  /** "America/Chicago (UTC-06:00)". */
  label: string;
}

/**
 * Every zone this server knows, UTC first, with its offset now. The list spells some zones the
 * old way (Asia/Calcutta); `include` adds a saved zone spelled otherwise (Asia/Kolkata).
 */
export function zoneOptions(include?: string | null, now = new Date()): ZoneOption[] {
  const zones = Intl.supportedValuesOf("timeZone").filter((z) => z !== "UTC");
  if (include && include !== "UTC" && !zones.includes(include)) zones.push(include);
  zones.sort();
  return ["UTC", ...zones].map((value) => ({
    value,
    label: `${value.replace(/_/g, " ")} (UTC${offsetText(offsetMinutes(now, value))})`,
  }));
}

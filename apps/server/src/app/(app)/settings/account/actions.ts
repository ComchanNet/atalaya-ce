"use server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireUser } from "@/server/auth/session";
import { db } from "@/server/db";
import { UNIT_SYSTEMS } from "@/lib/units";
import { setTheme, THEMES } from "@/server/theme";
import { isLocale } from "@/lib/locale";
import { isTimeZone } from "@/lib/time-zone";
import { setLocale } from "@/server/locale";
import { setTimeZone } from "@/server/time-zone";
import { setUnits } from "@/server/unit-system";

export async function setThemeAction(theme: string): Promise<{ ok: boolean }> {
  const user = await requireUser();
  const parsed = z.enum(THEMES).safeParse(theme);
  if (!parsed.success) return { ok: false };
  await setTheme(db(), user.id, parsed.data);
  // The theme is set on <html> by the root layout.
  revalidatePath("/", "layout");
  return { ok: true };
}

export async function setUnitsAction(units: string): Promise<{ ok: boolean }> {
  const user = await requireUser();
  const parsed = z.enum(UNIT_SYSTEMS).safeParse(units);
  if (!parsed.success) return { ok: false };
  await setUnits(db(), user.id, parsed.data);
  // Measurements are rendered on the server, on many pages.
  revalidatePath("/", "layout");
  return { ok: true };
}

/** A locale for dates and numbers, or "" to follow the browser. */
export async function setLocaleAction(locale: string): Promise<{ ok: boolean }> {
  const user = await requireUser();
  if (locale !== "" && !isLocale(locale)) return { ok: false };
  await setLocale(db(), user.id, locale || null);
  // Dates and numbers are rendered on the server, on many pages.
  revalidatePath("/", "layout");
  return { ok: true };
}

/** An IANA zone, or "" to follow the browser. */
export async function setTimeZoneAction(timeZone: string): Promise<{ ok: boolean }> {
  const user = await requireUser();
  if (timeZone !== "" && !isTimeZone(timeZone)) return { ok: false };
  await setTimeZone(db(), user.id, timeZone || null);
  // Times are rendered on the server, on many pages.
  revalidatePath("/", "layout");
  return { ok: true };
}

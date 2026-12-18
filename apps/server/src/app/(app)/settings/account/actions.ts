"use server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireUser } from "@/server/auth/session";
import { db } from "@/server/db";
import { UNIT_SYSTEMS } from "@/lib/units";
import { setTheme, THEMES } from "@/server/theme";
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

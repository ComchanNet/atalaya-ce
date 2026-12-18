"use server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireUser } from "@/server/auth/session";
import { db } from "@/server/db";
import { setTheme, THEMES } from "@/server/theme";

export async function setThemeAction(theme: string): Promise<{ ok: boolean }> {
  const user = await requireUser();
  const parsed = z.enum(THEMES).safeParse(theme);
  if (!parsed.success) return { ok: false };
  await setTheme(db(), user.id, parsed.data);
  // The theme is set on <html> by the root layout.
  revalidatePath("/", "layout");
  return { ok: true };
}

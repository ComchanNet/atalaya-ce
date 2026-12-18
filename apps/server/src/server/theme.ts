// A user's colour theme: stored on the user, applied by the root layout as <html data-theme>.
import { themePreference, users, type Database, type ThemePreference } from "@atalaya/db";
import { eq } from "drizzle-orm";

export const THEMES = themePreference.enumValues;
export type { ThemePreference };

/** Pages nobody is signed in to (sign-in, password reset) follow the device. */
export const SIGNED_OUT_THEME: ThemePreference = "system";

export async function themeOf(db: Database, userId: string): Promise<ThemePreference> {
  const [row] = await db.select({ theme: users.theme }).from(users).where(eq(users.id, userId)).limit(1);
  return row?.theme ?? SIGNED_OUT_THEME;
}

export async function setTheme(db: Database, userId: string, theme: ThemePreference): Promise<void> {
  await db.update(users).set({ theme }).where(eq(users.id, userId));
}

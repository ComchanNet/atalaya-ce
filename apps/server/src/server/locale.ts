// The locale dates and numbers are written in: the one the user picked in Profile & account, else
// the browser's (Accept-Language), else British English.
import { users, type Database } from "@atalaya/db";
import { eq } from "drizzle-orm";
import { headers } from "next/headers";
import { cache } from "react";
import { DEFAULT_LOCALE, digitsIn, isLocale, localeFrom, type Digits } from "@/lib/locale";
import { getSession } from "@/server/auth/session";
import { db } from "@/server/db";

/** The locale the user picked, or null to follow the browser. */
export async function localeOf(database: Database, userId: string): Promise<string | null> {
  const [row] = await database
    .select({ locale: users.locale })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return isLocale(row?.locale) ? row.locale : null;
}

export async function setLocale(database: Database, userId: string, locale: string | null): Promise<void> {
  await database.update(users).set({ locale }).where(eq(users.id, userId));
}

/** The locale the browser asks for, or null if it names none this runtime knows. */
export const browserLocale = async (): Promise<string | null> =>
  localeFrom((await headers()).get("accept-language"));

/** The locale for this request. */
export const viewerLocale = cache(async (): Promise<string> => {
  const session = await getSession();
  const chosen = session ? await localeOf(db(), session.user.id) : null;
  return chosen ?? (await browserLocale()) ?? DEFAULT_LOCALE;
});

export const viewerDigits = async (): Promise<Digits> => digitsIn(await viewerLocale());

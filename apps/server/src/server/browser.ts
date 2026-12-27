// What a user's browser last said about its time zone and locale, kept for notifications: they are
// written by a worker, which has no request to read either from.
import { users, type Database } from "@atalaya/db";
import { and, eq, or, sql } from "drizzle-orm";

/** Saves what the browser said. Writes only when it changed; what it did not say stays. */
export async function rememberBrowser(
  database: Database,
  userId: string,
  { timeZone, locale }: { timeZone: string | null; locale: string | null },
): Promise<void> {
  if (!timeZone && !locale) return;
  await database
    .update(users)
    .set({
      ...(timeZone ? { browserTimeZone: timeZone } : {}),
      ...(locale ? { browserLocale: locale } : {}),
    })
    .where(
      and(
        eq(users.id, userId),
        or(
          timeZone ? sql`${users.browserTimeZone} IS DISTINCT FROM ${timeZone}` : undefined,
          locale ? sql`${users.browserLocale} IS DISTINCT FROM ${locale}` : undefined,
        ),
      ),
    );
}

import { randomBytes } from "node:crypto";
import { appendAuditEvent, users, type Database } from "@atalaya/db";
import { count, eq, sql } from "drizzle-orm";
import type { Logger } from "pino";
import type { Auth } from "./auth";

const BOOTSTRAP_LOCK = 727003;
export const BOOTSTRAP_USERNAME = "admin";

export function generatePassword(): string {
  // 24 characters from 18 random bytes; URL-safe so it is easy to copy from a log.
  return randomBytes(18).toString("base64url");
}

/**
 * Creates the `admin` site admin when the database has no users. Runs under an advisory lock so
 * only one replica creates it. The password comes from ATALAYA_ADMIN_PASSWORD or is generated and
 * logged once. Either way the admin must choose a new password at first sign-in.
 */
export async function bootstrapAdmin(opts: {
  db: Database;
  auth: Auth;
  logger: Logger;
  email: string;
  password?: string;
}): Promise<{ created: boolean; generated: boolean }> {
  const { db, auth, logger } = opts;
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${BOOTSTRAP_LOCK})`);
    const [row] = await tx.select({ n: count() }).from(users);
    if ((row?.n ?? 0) > 0) return { created: false, generated: false };

    const generated = !opts.password;
    const password = opts.password ?? generatePassword();
    // createUser without a session is a trusted server call. It uses its own connection, which
    // is fine: the advisory lock is what keeps a second replica out.
    const { user } = await auth.api.createUser({
      body: {
        email: opts.email,
        password,
        name: "Administrator",
        role: "site_admin",
        data: { username: BOOTSTRAP_USERNAME, displayUsername: BOOTSTRAP_USERNAME, mustChangePassword: true },
      },
    });
    // Set explicitly: admin.createUser may drop fields marked input:false.
    await tx
      .update(users)
      .set({
        username: BOOTSTRAP_USERNAME,
        displayUsername: BOOTSTRAP_USERNAME,
        mustChangePassword: true,
        role: "site_admin",
      })
      .where(eq(users.id, user.id));
    await appendAuditEvent(tx, {
      actorKind: "system",
      action: "user.bootstrap_admin",
      resourceType: "user",
      resourceId: user.id,
      details: { username: BOOTSTRAP_USERNAME, passwordSource: generated ? "generated" : "env" },
    });

    if (generated) {
      // Logged once, on the run that creates the account. Never stored in plain text.
      logger.warn(
        { username: BOOTSTRAP_USERNAME, initialPassword: password },
        "Created the initial admin account. Sign in with this password; you will be asked to change it.",
      );
    } else {
      logger.warn(
        { username: BOOTSTRAP_USERNAME },
        "Created the initial admin account with ATALAYA_ADMIN_PASSWORD. You will be asked to change it at first sign-in.",
      );
    }
    return { created: true, generated };
  });
}

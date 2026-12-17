import { migrate } from "drizzle-orm/node-postgres/migrator";
import { createDatabase } from "./client";

/** Applies every pending migration in `migrationsFolder`. Safe to run from several replicas at once. */
export async function runMigrations(url: string, migrationsFolder: string): Promise<void> {
  const db = createDatabase({ url, max: 1, applicationName: "atalaya-migrate" });
  try {
    // Serialise concurrent runs; drizzle's migrator is not safe to run in parallel.
    await db.$client.query("SELECT pg_advisory_lock(727001)");
    await migrate(db, { migrationsFolder });
  } finally {
    await db.$client.query("SELECT pg_advisory_unlock(727001)").catch(() => undefined);
    await db.$client.end();
  }
}

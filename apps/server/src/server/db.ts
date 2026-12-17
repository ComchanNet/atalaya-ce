import { createDatabase, type Database } from "@atalaya/db";
import { env } from "@/env";

const globalForDb = globalThis as unknown as { atalayaDb?: Database };

/** One pool per process, kept across dev hot reloads. */
export function db(): Database {
  return (globalForDb.atalayaDb ??= createDatabase({
    url: env().DATABASE_URL,
    applicationName: "atalaya-server",
  }));
}

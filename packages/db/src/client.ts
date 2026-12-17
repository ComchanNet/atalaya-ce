import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema";

export type Database = NodePgDatabase<typeof schema> & { $client: pg.Pool };

export interface CreateDatabaseOptions {
  url: string;
  max?: number;
  applicationName?: string;
}

export function createDatabase({
  url,
  max = 10,
  applicationName = "atalaya",
}: CreateDatabaseOptions): Database {
  const pool = new pg.Pool({ connectionString: url, max, application_name: applicationName });
  return drizzle({ client: pool, schema, casing: "snake_case" });
}

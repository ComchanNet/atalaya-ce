import { sql } from "drizzle-orm";
import { db } from "./db";
import { redis } from "./redis";

const withTimeout = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), ms))]);

export interface Health {
  ok: boolean;
  checks: Record<string, "ok" | string>;
}

export async function checkHealth(): Promise<Health> {
  const checks: Health["checks"] = {};
  const [pg, rd] = await Promise.allSettled([
    withTimeout(db().execute(sql`SELECT 1`), 2000),
    withTimeout(redis().ping(), 2000),
  ]);
  checks.postgres = pg.status === "fulfilled" ? "ok" : String((pg.reason as Error)?.message ?? pg.reason);
  checks.redis = rd.status === "fulfilled" ? "ok" : String((rd.reason as Error)?.message ?? rd.reason);
  return { ok: Object.values(checks).every((v) => v === "ok"), checks };
}

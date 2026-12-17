import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { GenericContainer, type StartedTestContainer } from "testcontainers";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "@atalaya/db/migrate";

let pg: StartedPostgreSqlContainer;
let redisC: StartedTestContainer;

beforeAll(async () => {
  [pg, redisC] = await Promise.all([
    new PostgreSqlContainer("timescale/timescaledb:latest-pg17").start(),
    new GenericContainer("redis:7-alpine").withExposedPorts(6379).start(),
  ]);
  Object.assign(process.env, {
    DATABASE_URL: pg.getConnectionUri(),
    REDIS_URL: `redis://${redisC.getHost()}:${redisC.getMappedPort(6379)}`,
    ATALAYA_PUBLIC_URL: "http://localhost:3000",
    BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
  });
  await runMigrations(
    pg.getConnectionUri(),
    fileURLToPath(new URL("../../../packages/db/drizzle", import.meta.url)),
  );
});

afterAll(async () => {
  const { db } = await import("@/server/db");
  const { redis } = await import("@/server/redis");
  await db().$client.end();
  redis().disconnect();
  await Promise.all([pg?.stop(), redisC?.stop()]);
});

describe("bootstrapAdmin", () => {
  it("creates exactly one admin even when replicas race, and it must change its password", async () => {
    const { auth } = await import("@/server/auth/auth");
    const { bootstrapAdmin } = await import("@/server/auth/bootstrap");
    const { db } = await import("@/server/db");
    const { users } = await import("@atalaya/db");
    const lines: Record<string, unknown>[] = [];
    const logger = pino({ level: "info" }, { write: (s: string) => void lines.push(JSON.parse(s)) });
    const opts = { db: db(), auth: auth(), logger, email: "admin@atalaya.invalid" };

    const results = await Promise.all([bootstrapAdmin(opts), bootstrapAdmin(opts), bootstrapAdmin(opts)]);
    expect(results.filter((r) => r.created)).toHaveLength(1);

    const rows = await db().select().from(users);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ username: "admin", role: "site_admin", mustChangePassword: true });

    const logged = lines.find((l) => typeof l.initialPassword === "string");
    expect(logged).toBeDefined();
    // The logged password signs in.
    const res = await auth().api.signInUsername({
      body: { username: "admin", password: logged!.initialPassword as string },
    });
    expect(res?.user.id).toBe(rows[0]!.id);

    expect((await bootstrapAdmin(opts)).created).toBe(false);
  });
});

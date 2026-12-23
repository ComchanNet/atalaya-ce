// The audit chain check that runs nightly and on demand.
import { fileURLToPath } from "node:url";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { appendAuditEvent, createDatabase, type Database } from "@atalaya/db";
import { runMigrations } from "@atalaya/db/migrate";
import { startTestDatabase } from "@atalaya/db/testing";
import { sql } from "drizzle-orm";
import { Redis } from "ioredis";
import { GenericContainer, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chainState, checkAuditChain } from "@/server/jobs/audit";
import { setTheme, themeOf } from "@/server/theme";
import { setUnits, unitsOf } from "@/server/unit-system";

let pg: StartedPostgreSqlContainer;
let redisC: StartedTestContainer;
let db: Database;
let redis: Redis;

beforeAll(async () => {
  [pg, redisC] = await Promise.all([
    startTestDatabase(),
    new GenericContainer("redis:7-alpine").withExposedPorts(6379).start(),
  ]);
  await runMigrations(
    pg.getConnectionUri(),
    fileURLToPath(new URL("../../../packages/db/drizzle", import.meta.url)),
  );
  db = createDatabase({ url: pg.getConnectionUri(), max: 3 });
  redis = new Redis(`redis://${redisC.getHost()}:${redisC.getMappedPort(6379)}`);
});

afterAll(async () => {
  await db?.$client.end();
  redis?.disconnect();
  await Promise.all([pg?.stop(), redisC?.stop()]);
});

describe("audit chain check", () => {
  it("walks the whole chain, one run at a time, and reports a break", async () => {
    for (let i = 0; i < 3; i++) await appendAuditEvent(db, { actorKind: "system", action: `test.${i}` });
    expect(await checkAuditChain(db, redis)).toMatchObject({ ok: true, checked: 3 });
    await appendAuditEvent(db, { actorKind: "system", action: "test.3" });
    expect(await checkAuditChain(db, redis)).toMatchObject({ ok: true, checked: 4 });

    // One run at a time across replicas.
    await redis.set("atalaya:lock:audit-verify", "1", "EX", 60);
    expect(await checkAuditChain(db, redis)).toBeNull();
    await redis.del("atalaya:lock:audit-verify");

    // An old row changed behind the trigger's back is found on the next run.
    await db.execute(sql`ALTER TABLE audit_events DISABLE TRIGGER audit_events_append_only`);
    await db.execute(sql`UPDATE audit_events SET action = 'test.x' WHERE action = 'test.1'`);
    await db.execute(sql`ALTER TABLE audit_events ENABLE TRIGGER audit_events_append_only`);
    expect(await checkAuditChain(db, redis)).toMatchObject({
      ok: false,
      checked: 1,
      broken: { reason: "hash" },
    });
    expect(await chainState(redis)).toMatchObject({ ok: false, broken: { reason: "hash" } });
  }, 120_000);
});

describe("audit entries removed from the end", () => {
  const unguarded = async (work: string) => {
    await db.execute(sql`ALTER TABLE audit_events DISABLE TRIGGER audit_events_append_only`);
    await db.execute(sql.raw(work));
    await db.execute(sql`ALTER TABLE audit_events ENABLE TRIGGER audit_events_append_only`);
  };

  it("are reported by every later check, until someone starts over", async () => {
    await unguarded("DELETE FROM audit_events");
    await redis.del("atalaya:audit:chain");
    for (let i = 0; i < 4; i++) await appendAuditEvent(db, { actorKind: "system", action: `end.${i}` });
    const intact = await checkAuditChain(db, redis);
    expect(intact).toMatchObject({ ok: true, checked: 4 });

    await unguarded("DELETE FROM audit_events WHERE action IN ('end.2', 'end.3')");
    const cut = { ok: false, broken: { id: intact!.lastId, reason: "missing" } };
    expect(await checkAuditChain(db, redis)).toMatchObject(cut);
    // New entries on the shortened log do not hide it.
    await appendAuditEvent(db, { actorKind: "system", action: "end.4" });
    expect(await checkAuditChain(db, redis)).toMatchObject(cut);

    await redis.del("atalaya:audit:chain");
    expect(await checkAuditChain(db, redis)).toMatchObject({ ok: true, checked: 3 });
  });

  it("are noticed after an upgrade too, from the last row an older version recorded", async () => {
    const { anchor, ...older } = (await chainState(redis))!;
    expect(anchor).toEqual({ id: older.lastId, hash: older.lastHash });
    await redis.set("atalaya:audit:chain", JSON.stringify(older));
    await unguarded("DELETE FROM audit_events WHERE action = 'end.4'");
    expect(await checkAuditChain(db, redis)).toMatchObject({ ok: false, broken: { reason: "missing" } });
  });
});

// Shares this file's database to avoid starting another container.
describe("theme preference", () => {
  it("defaults to light for existing accounts, and keeps a choice", async () => {
    await db.execute(
      sql`INSERT INTO users (id, name, email) VALUES ('theme-user', 'Theme', 'theme@atalaya.invalid')`,
    );
    expect(await themeOf(db, "theme-user")).toBe("light");
    await setTheme(db, "theme-user", "dark");
    expect(await themeOf(db, "theme-user")).toBe("dark");
    // Unknown users (a session for a deleted account) get the signed-out theme: light.
    expect(await themeOf(db, "nobody")).toBe("light");
  });
});

describe("units preference", () => {
  it("defaults to metric for existing accounts, and keeps a choice", async () => {
    await db.execute(
      sql`INSERT INTO users (id, name, email) VALUES ('units-user', 'Units', 'units@atalaya.invalid')`,
    );
    expect(await unitsOf(db, "units-user")).toBe("metric");
    await setUnits(db, "units-user", "imperial");
    expect(await unitsOf(db, "units-user")).toBe("imperial");
    expect(await unitsOf(db, "nobody")).toBe("metric");
  });
});

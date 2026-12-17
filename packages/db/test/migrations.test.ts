import { fileURLToPath } from "node:url";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appendAuditEvent, chainHash, createDatabase, type Database } from "../src";
import { runMigrations } from "../src/migrate";
import { auditEvents } from "../src/schema";

const migrations = fileURLToPath(new URL("../drizzle", import.meta.url));
let container: StartedPostgreSqlContainer;
let db: Database;

beforeAll(async () => {
  container = await new PostgreSqlContainer("timescale/timescaledb:latest-pg17").start();
  // Twice, concurrently: replicas may start together.
  await Promise.all([
    runMigrations(container.getConnectionUri(), migrations),
    runMigrations(container.getConnectionUri(), migrations),
  ]);
  db = createDatabase({ url: container.getConnectionUri(), max: 2 });
});

afterAll(async () => {
  await db?.$client.end();
  await container?.stop();
});

describe("schema v1", () => {
  it("makes telemetry_samples a hypertable with a daily aggregate", async () => {
    const hyper = await db.execute(sql`SELECT hypertable_name FROM timescaledb_information.hypertables`);
    expect(hyper.rows.map((r) => r.hypertable_name)).toContain("telemetry_samples");
    const caggs = await db.execute(sql`SELECT view_name FROM timescaledb_information.continuous_aggregates`);
    expect(caggs.rows.map((r) => r.view_name)).toContain("telemetry_daily");
  });

  it("chains audit events and refuses to change them", async () => {
    await appendAuditEvent(db, { actorKind: "system", action: "test.one", details: { b: 2, a: 1 } });
    await appendAuditEvent(db, { actorKind: "system", action: "test.two" });
    const rows = await db.select().from(auditEvents).orderBy(auditEvents.id);
    expect(rows).toHaveLength(2);
    const [first, second] = rows as [(typeof rows)[0], (typeof rows)[0]];
    expect(first.prevHash).toBeNull();
    expect(second.prevHash?.equals(first.hash)).toBe(true);
    expect(
      chainHash(
        null,
        { actorKind: "system", action: "test.one", details: { a: 1, b: 2 } },
        first.occurredAt,
      ).equals(first.hash),
    ).toBe(true);

    const cause = (p: Promise<unknown>) =>
      p.then(
        () => "no error",
        (e: Error) => String((e.cause as Error)?.message),
      );
    expect(await cause(db.execute(sql`UPDATE audit_events SET action = 'x'`))).toMatch(/append-only/);
    expect(await cause(db.execute(sql`DELETE FROM audit_events`))).toMatch(/append-only/);
  });
});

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

  it("compresses after 30 days, keeps raw rows 13 months, and refreshes the daily aggregate", async () => {
    const jobs = await db.execute(
      sql`SELECT proc_name, hypertable_name, config FROM timescaledb_information.jobs WHERE proc_name LIKE 'policy_%'`,
    );
    const procs = jobs.rows.map((r) => `${String(r.proc_name)}:${String(r.hypertable_name)}`).sort();
    expect(procs).toEqual(
      expect.arrayContaining([
        "policy_compression:telemetry_samples",
        "policy_retention:telemetry_samples",
        expect.stringMatching(/^policy_refresh_continuous_aggregate:/),
      ]),
    );
    const retention = jobs.rows.find((r) => r.proc_name === "policy_retention");
    expect(JSON.stringify(retention?.config)).toContain("1 year 1 mon");
  });

  it("answers today's samples from the daily aggregate in real time", async () => {
    const id = "00000000-0000-4000-8000-000000000001";
    await db.execute(sql`
      INSERT INTO telemetry_samples (repeater_id, collected_at, outcome, battery_mv, temperature_c)
      VALUES (${id}, now() - interval '2 hours', 'ok', 4000, 10),
             (${id}, now() - interval '1 hour', 'ok', 3900, 14),
             (${id}, now(), 'edge_offline', NULL, NULL)`);
    const day = await db.execute(
      sql`SELECT samples, ok_samples, battery_mv_avg, temperature_c_max FROM telemetry_daily WHERE repeater_id = ${id}`,
    );
    const total = day.rows.reduce((n, r) => n + Number(r.samples), 0);
    expect(total).toBe(3);
    expect(
      day.rows.some((r) => Number(r.temperature_c_max) === 14 || Number(r.temperature_c_max) === 10),
    ).toBe(true);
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

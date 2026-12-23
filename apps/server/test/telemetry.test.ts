// Milestone 5: the telemetry schedule across replicas and restarts, explicit gaps, and samples.
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import {
  commands,
  createDatabase,
  edges,
  radios,
  repeaters,
  telemetrySamples,
  users,
  type Database,
} from "@atalaya/db";
import { runMigrations } from "@atalaya/db/migrate";
import { startTestDatabase } from "@atalaya/db/testing";
import { eq } from "drizzle-orm";
import { Redis } from "ioredis";
import pino from "pino";
import { GenericContainer, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { keys } from "@/server/gateway/bus";
import {
  FOLLOW_UPS,
  offsetFor,
  queueTelemetryFollowUp,
  reconcileTelemetrySchedules,
  schedulerId,
  startTelemetryWorker,
  telemetryQueue,
} from "@/server/jobs/telemetry";
import { batteryPercent } from "@/lib/battery";
import {
  collectTelemetry,
  healthOf,
  latestTelemetry,
  recordTelemetry,
  telemetrySeries,
} from "@/server/services/telemetry";
import { onRepeaterCommandFinished } from "@/server/services/repeaters";

const log = pino({ level: "silent" });
let pg: StartedPostgreSqlContainer;
let redisC: StartedTestContainer;
let db: Database;
let redis: Redis;
let ownerId: string;
let edgeId: string;
let radioId: string;

async function addRepeater(name: string, status = "ready", telemetryEnabled = true) {
  const [r] = await db
    .insert(repeaters)
    .values({
      ownerId,
      radioId,
      technology: "meshcore",
      publicKey: randomUUID().replace(/-/g, "").padEnd(64, "b"),
      name,
      status,
      telemetryEnabled,
    })
    .returning();
  return r!;
}

beforeAll(async () => {
  [pg, redisC] = await Promise.all([
    startTestDatabase(),
    new GenericContainer("redis:7-alpine").withExposedPorts(6379).start(),
  ]);
  await runMigrations(
    pg.getConnectionUri(),
    fileURLToPath(new URL("../../../packages/db/drizzle", import.meta.url)),
  );
  db = createDatabase({ url: pg.getConnectionUri(), max: 5 });
  redis = new Redis(`redis://${redisC.getHost()}:${redisC.getMappedPort(6379)}`);
  ownerId = randomUUID();
  await db.insert(users).values({ id: ownerId, name: "Owner", email: "o@example.com", username: "o" });
  const [edge] = await db
    .insert(edges)
    .values({ ownerId, name: "Edge", keyPrefix: "p", keyHash: randomUUID() })
    .returning();
  edgeId = edge!.id;
  const [radio] = await db
    .insert(radios)
    .values({
      edgeId,
      ownerId,
      name: "Radio",
      technology: "meshcore",
      transport: "simulated",
      transportConfig: { kind: "simulated", seed: "t" },
      status: "active",
      linkStatus: "disconnected",
    })
    .returning();
  radioId = radio!.id;
});

afterAll(async () => {
  await db?.$client.end();
  redis?.disconnect();
  await Promise.all([pg?.stop(), redisC?.stop()]);
});

describe("health and battery", () => {
  it("spreads repeaters across the interval, the same way every time", () => {
    const hour = 3_600_000;
    const ids = Array.from({ length: 200 }, () => randomUUID());
    const offsets = ids.map((id) => offsetFor(id, hour));
    expect(offsets.every((o) => o >= 0 && o < hour)).toBe(true);
    expect(offsetFor(ids[0]!, hour)).toBe(offsets[0]);
    // Every quarter of the hour gets some.
    const quarters = new Set(offsets.map((o) => Math.floor(o / (hour / 4))));
    expect(quarters.size).toBe(4);
  });

  it("calls a repeater online, stale, offline or unknown by its last good sample", () => {
    const now = Date.parse("2026-12-18T12:00:00Z");
    const ago = (min: number) => new Date(now - min * 60_000);
    expect(healthOf(ago(50), 60, now)).toBe("online");
    expect(healthOf(ago(130), 60, now)).toBe("stale");
    expect(healthOf(ago(25 * 60), 60, now)).toBe("offline");
    expect(healthOf(null, 60, now)).toBe("unknown");
  });

  it("estimates a lithium cell's charge from its voltage", () => {
    expect(batteryPercent(4200)).toBe(100);
    expect(batteryPercent(3700)).toBe(40);
    expect(batteryPercent(3950)).toBe(80);
    expect(batteryPercent(2900)).toBe(0);
    expect(batteryPercent(null)).toBeNull();
  });

  it("reads a LiFePO4 cell with its own curve, and no charge without a battery", () => {
    expect(batteryPercent(3300)).toBe(5);
    expect(batteryPercent(3300, "lifepo4")).toBeGreaterThan(50);
    expect(batteryPercent(3200, "lifepo4")).toBe(25);
    expect(batteryPercent(3100, "lifepo4")).toBeLessThan(20);
    expect(batteryPercent(3650, "lifepo4")).toBe(100);
    expect(batteryPercent(3300, "none")).toBeNull();
  });
});

describe("the schedule", () => {
  it("runs each repeater once per interval across two replicas and a restart", async () => {
    const a = await addRepeater("Alpha");
    const b = await addRepeater("Bravo");
    const c = await addRepeater("Charlie", "partial");
    await addRepeater("Untrusted", "untrusted");
    await addRepeater("Disabled", "ready", false);
    const everyMs = 1_000;
    const runs: { repeaterId: string; jobId: string }[] = [];
    /** Until each of the three has run this often. */
    const runsReach = (n: number) =>
      vi.waitFor(
        () => {
          for (const rep of [a, b, c])
            expect(runs.filter((r) => r.repeaterId === rep.id).length).toBeGreaterThanOrEqual(n);
        },
        { timeout: 20_000, interval: 50 },
      );
    const start = () =>
      startTelemetryWorker({
        connection: redis.duplicate({ maxRetriesPerRequest: null }),
        db,
        redis,
        logger: log,
        schedule: { everyMs },
        collect: async (repeaterId, job) => {
          runs.push({ repeaterId, jobId: job.id ?? "" });
          return "sent";
        },
      });

    // Two replicas start together and both reconcile.
    let replicas = [start(), start()];
    await Promise.all(replicas.map((r) => r.ready));
    const q = telemetryQueue(redis);
    const ids = (await q.getJobSchedulers(0, -1)).map((s) => s.key ?? s.id).sort();
    expect(ids).toEqual([a, b, c].map((r) => schedulerId(r.id)).sort());
    await runsReach(3);

    // Restart both: the schedulers are kept as they are, not re-added.
    await Promise.all(replicas.map((r) => r.close()));
    expect(await reconcileTelemetrySchedules(db, redis, { everyMs })).toEqual({
      added: 0,
      changed: 0,
      kept: 3,
      removed: 0,
    });
    replicas = [start(), start()];
    await Promise.all(replicas.map((r) => r.ready));
    await runsReach(6);
    await Promise.all(replicas.map((r) => r.close()));

    // No iteration ran twice, and runs of one repeater are an interval apart. A job's ID ends with the
    // time it was scheduled for; when it ran also depends on how busy the computer is.
    expect(new Set(runs.map((r) => r.jobId)).size).toBe(runs.length);
    for (const rep of [a, b, c]) {
      const times = runs
        .filter((r) => r.repeaterId === rep.id)
        .map((r) => Number(r.jobId.split(":").at(-1)))
        .sort((x, y) => x - y);
      expect(times.every((t) => Math.abs(t - Date.now()) < 600_000)).toBe(true);
      expect(times.length).toBeGreaterThanOrEqual(6);
      for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThan(everyMs * 0.6);
    }
    expect(runs.some((r) => ![a.id, b.id, c.id].includes(r.repeaterId))).toBe(false);

    // A removed repeater's scheduler goes at the next reconcile.
    await db.delete(repeaters).where(eq(repeaters.id, c.id));
    expect(await reconcileTelemetrySchedules(db, redis, { everyMs })).toMatchObject({ removed: 1, kept: 2 });
    await Promise.all([a, b].map((r) => q.removeJobScheduler(schedulerId(r.id))));
  }, 60_000);
});

describe("follow-ups after a failed scheduled collection", () => {
  const failed = async (repeaterId: string, origin: "scheduler" | "user", status = "timeout") => {
    const [cmd] = await db
      .insert(commands)
      .values({
        repeaterId,
        edgeId,
        radioId,
        kind: "telemetry",
        operations: [{ kind: "login", role: "admin" }, { kind: "status" }, { kind: "telemetry" }],
        status,
        origin,
        sentAt: new Date(),
        completedAt: new Date(),
        result: { results: [{ index: 0, ok: false, code: "timeout", error: "no reply" }] },
      } as typeof commands.$inferInsert)
      .returning();
    return cmd!;
  };
  const followUps = async (repeaterId: string) =>
    (await telemetryQueue(redis).getDelayed()).filter(
      (j) => j.name === "follow-up" && j.data.repeaterId === repeaterId,
    );

  it("asks twice more, five minutes apart, then waits for the next interval", async () => {
    const rep = await addRepeater("Retried");
    // The scheduled run fails on the mesh: a follow-up five minutes later.
    const first = await failed(rep.id, "scheduler");
    await onRepeaterCommandFinished(db, redis, first.id);
    let queued = await followUps(rep.id);
    expect(queued).toHaveLength(1);
    expect(queued[0]!.opts.delay).toBe(5 * 60_000);
    // A repeated finish of the same command queues nothing more.
    await onRepeaterCommandFinished(db, redis, first.id);
    expect(await followUps(rep.id)).toHaveLength(1);
    // The first follow-up fails too: one more. The second fails: none, until the next interval.
    await onRepeaterCommandFinished(db, redis, (await failed(rep.id, "scheduler", "failed")).id);
    expect(await followUps(rep.id)).toHaveLength(FOLLOW_UPS);
    await onRepeaterCommandFinished(db, redis, (await failed(rep.id, "scheduler")).id);
    queued = await followUps(rep.id);
    expect(queued).toHaveLength(FOLLOW_UPS);
    await Promise.all(queued.map((j) => j.remove()));
  });

  it("leaves a failed manual request alone", async () => {
    const rep = await addRepeater("Manual");
    await onRepeaterCommandFinished(db, redis, (await failed(rep.id, "user")).id);
    expect(await followUps(rep.id)).toHaveLength(0);
  });

  it("runs a follow-up as a collection, and starts the count again at the next scheduled run", async () => {
    const rep = await addRepeater("Counted");
    const runs: string[] = [];
    const worker = startTelemetryWorker({
      connection: redis.duplicate({ maxRetriesPerRequest: null }),
      db,
      redis,
      logger: log,
      schedule: { everyMs: 3_600_000 },
      collect: async (repeaterId, job) => {
        if (repeaterId === rep.id) runs.push(job.name);
        return "sent";
      },
    });
    await worker.ready;
    const until = async (n: number) => {
      for (let i = 0; i < 100 && runs.length < n; i++) await new Promise((r) => setTimeout(r, 50));
    };
    expect(await queueTelemetryFollowUp(redis, rep.id, randomUUID(), 10)).toBe(1);
    expect(await queueTelemetryFollowUp(redis, rep.id, randomUUID(), 10)).toBe(2);
    expect(await queueTelemetryFollowUp(redis, rep.id, randomUUID(), 10)).toBeNull();
    await until(2);
    expect(runs).toEqual(["follow-up", "follow-up"]);
    // The next scheduled run resets the count: its failure gets two follow-ups again.
    await telemetryQueue(redis).add("collect", { repeaterId: rep.id });
    await until(3);
    expect(runs[2]).toBe("collect");
    expect(await queueTelemetryFollowUp(redis, rep.id, randomUUID(), 10)).toBe(1);
    await until(4);
    await worker.close();
    expect(runs).toEqual(["follow-up", "follow-up", "collect", "follow-up"]);
    const q = telemetryQueue(redis);
    for (const s of await q.getJobSchedulers(0, -1)) await q.removeJobScheduler(s.key ?? s.id!);
  }, 30_000);
});

describe("collection", () => {
  it("records an offline edge or radio as a gap instead of asking", async () => {
    const rep = await addRepeater("Gap");
    expect(await collectTelemetry(db, redis, rep.id)).toBe("edge_offline");
    await redis.set(keys.edgeOwner(edgeId), "replica-x");
    expect(await collectTelemetry(db, redis, rep.id)).toBe("radio_offline");
    await redis.del(keys.edgeOwner(edgeId));
    const rows = await db.select().from(telemetrySamples).where(eq(telemetrySamples.repeaterId, rep.id));
    expect(rows.map((r) => r.outcome).sort()).toEqual(["edge_offline", "radio_offline"]);
    expect(await db.select().from(commands).where(eq(commands.repeaterId, rep.id))).toEqual([]);
  });

  it("turns a finished collection into a sample, and a timeout into a gap", async () => {
    const rep = await addRepeater("Sampled");
    const ops = [{ kind: "login", role: "admin" }, { kind: "status" }, { kind: "telemetry" }];
    const [ok] = await db
      .insert(commands)
      .values({
        repeaterId: rep.id,
        edgeId,
        radioId,
        kind: "telemetry",
        operations: ops,
        status: "succeeded",
        origin: "scheduler",
        sentAt: new Date(Date.now() - 70_000),
        completedAt: new Date(Date.now() - 60_000),
        result: {
          results: [
            { index: 0, ok: true, data: { role: "admin" } },
            {
              index: 1,
              ok: true,
              data: { batteryMv: 3950, noiseFloor: -112, lastSnr: 7.25, floodDups: 2, recvErrors: 142_000 },
            },
            { index: 2, ok: true, data: { lpp: [{ channel: 1, type: "temperature", value: 9.5 }] } },
          ],
        },
      })
      .returning();
    const [late] = await db
      .insert(commands)
      .values({
        repeaterId: rep.id,
        edgeId,
        radioId,
        kind: "telemetry",
        operations: ops,
        status: "timeout",
        origin: "scheduler",
        sentAt: new Date(Date.now() - 60_000),
        completedAt: new Date(),
        result: { results: [{ index: 0, ok: true }] },
      })
      .returning();
    await recordTelemetry(db, ok!.id);
    await recordTelemetry(db, late!.id);
    await recordTelemetry(db, ok!.id); // a repeated result adds nothing
    const rows = await db
      .select()
      .from(telemetrySamples)
      .where(eq(telemetrySamples.repeaterId, rep.id))
      .orderBy(telemetrySamples.collectedAt);
    expect(rows.map((r) => r.outcome)).toEqual(["ok", "timeout"]);
    expect(rows[0]).toMatchObject({ batteryMv: 3950, noiseFloor: -112, lastSnr: 7.25, temperatureC: 9.5 });
    expect(rows[0]!.extra).toMatchObject({ floodDups: 2, recvErrors: 142_000 });
    const series = await telemetrySeries(db, rep.id, "24h");
    expect(series.points[0]).toMatchObject({ ok: true, recvErrors: 142_000 });

    const latest = (await latestTelemetry(db, [rep.id])).get(rep.id)!;
    expect(latest.lastOk?.batteryMv).toBe(3950);
    expect(latest.lastAttempt?.outcome).toBe("timeout");
  });

  it("serves 7 days of hourly samples with the offline hours marked", async () => {
    const rep = await addRepeater("Week");
    const now = new Date();
    const hour = 3_600_000;
    const rows = Array.from({ length: 168 }, (_, i) => {
      const at = new Date(now.getTime() - (167 - i) * hour);
      const offline = i >= 50 && i < 56; // six hours with the edge down
      return offline
        ? { repeaterId: rep.id, collectedAt: at, outcome: "edge_offline" as const }
        : { repeaterId: rep.id, collectedAt: at, outcome: "ok" as const, batteryMv: 3800 + (i % 24) * 10 };
    });
    await db.insert(telemetrySamples).values(rows);
    const week = await telemetrySeries(db, rep.id, "7d", new Date(now.getTime() + 1000));
    expect(week.points).toHaveLength(168);
    expect(week.stepMs).toBe(hour);
    expect(week.points.filter((p) => !p.ok).map((p) => p.outcome)).toEqual(Array(6).fill("edge_offline"));
    const year = await telemetrySeries(db, rep.id, "1y", new Date(now.getTime() + 1000));
    expect(year.stepMs).toBe(86_400_000);
    expect(year.points.length).toBeGreaterThanOrEqual(7);
    expect(year.points.every((p) => p.ok && p.batteryMv !== null)).toBe(true);
  });
});

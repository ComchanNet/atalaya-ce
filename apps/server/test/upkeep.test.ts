// What runs without anyone watching: emails sent once however their record goes, refused ones not
// tried again, old records removed, and a changed battery type checked against its alert.
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  alertStates,
  auditEvents,
  commands,
  configChangeSets,
  configSnapshots,
  createDatabase,
  edges,
  emailDeliveries,
  radios,
  repeaters,
  telemetrySamples,
  users,
  type Database,
} from "@atalaya/db";
import { runMigrations } from "@atalaya/db/migrate";
import { startTestDatabase } from "@atalaya/db/testing";
import { MailError, type SendOutcome } from "@atalaya/mailer";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { eq, inArray, sql } from "drizzle-orm";
import { Redis } from "ioredis";
import pino from "pino";
import { GenericContainer, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { enqueueMail, startMailWorker } from "@/server/jobs/mail";
import { batteryReading } from "@/server/notifications/alerts";
import { setBattery } from "@/server/services/repeaters";
import { KEEP_DAYS, PRUNE_BATCH, pruneRecords } from "@/server/services/retention";

const provider = vi.hoisted(() => ({ send: vi.fn() }));
const store = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock("@/env", () => ({ env: () => ({}) }));
vi.mock("@/server/db", () => ({ db: () => store.db }));
vi.mock("@/server/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@atalaya/mailer", async (actual) => ({
  ...(await actual<object>()),
  createMailer: () => ({ kind: "postal", send: provider.send }),
}));
import { deliver } from "@/server/mail";

const DAY = 86_400_000;
const email = (to: string) => ({ to, subject: "s", text: "t", html: "h" });
let pg: StartedPostgreSqlContainer;
let redisC: StartedTestContainer;
let db: Database;
let redis: Redis;
const ownerId = randomUUID();
let edgeId: string;
let repeaterId: string;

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
  store.db = db;
  redis = new Redis(`redis://${redisC.getHost()}:${redisC.getMappedPort(6379)}`);
  await db.insert(users).values({ id: ownerId, name: "Owner", email: "o@example.com", username: "o" });
  const [edge] = await db
    .insert(edges)
    .values({ ownerId, name: "Edge", keyPrefix: "p", keyHash: "h" })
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
      transportConfig: { kind: "simulated", seed: "u" },
      status: "active",
    })
    .returning();
  const [rep] = await db
    .insert(repeaters)
    .values({
      ownerId,
      radioId: radio!.id,
      technology: "meshcore",
      publicKey: "c".repeat(64),
      name: "Hilltop",
      status: "ready",
    })
    .returning();
  repeaterId = rep!.id;
});

afterAll(async () => {
  await db?.$client.end();
  redis?.disconnect();
  await Promise.all([pg?.stop(), redisC?.stop()]);
});

const deliveries = (to: string) => db.select().from(emailDeliveries).where(eq(emailDeliveries.toEmail, to));

describe("sending email", () => {
  it("does not fail once the provider has it, even if the record cannot be written", async () => {
    provider.send.mockResolvedValue({ status: "sent" } satisfies SendOutcome);
    store.db = {
      insert: () => ({ values: () => Promise.reject(new Error("the database is restarting")) }),
    };
    try {
      expect(await deliver("notification", email("once@example.com"))).toBe("sent");
    } finally {
      store.db = db;
    }
    expect(provider.send).toHaveBeenCalledTimes(1);
  });

  it("tries a refused address once, and marks the notification failed", async () => {
    provider.send.mockReset().mockRejectedValue(new MailError("not a valid address", true));
    const marks: string[] = [];
    const connection = redis.duplicate({ maxRetriesPerRequest: null });
    const worker = startMailWorker({
      connection,
      logger: pino({ level: "silent" }),
      deliver,
      markNotification: async (id, status) => void marks.push(`${id} ${status}`),
    });
    try {
      const failed = new Promise<{ attemptsMade: number; finished: boolean }>((resolve) =>
        worker.on("failed", (job) =>
          resolve({ attemptsMade: job!.attemptsMade, finished: job!.finishedOn !== undefined }),
        ),
      );
      await enqueueMail(redis, {
        kind: "notification",
        notificationId: "n1",
        email: email("bad@example.com"),
      });
      expect(await failed).toEqual({ attemptsMade: 1, finished: true });
      expect(marks).toEqual(["n1 failed"]);
      expect(provider.send).toHaveBeenCalledTimes(1);
      expect((await deliveries("bad@example.com")).map((d) => [d.status, d.error])).toEqual([
        ["failed", "not a valid address"],
      ]);
    } finally {
      await worker.close();
      connection.disconnect();
    }
  });

  it("does not send again when only marking the notification failed", async () => {
    provider.send.mockReset().mockResolvedValue({ status: "sent" } satisfies SendOutcome);
    const connection = redis.duplicate({ maxRetriesPerRequest: null });
    const worker = startMailWorker({
      connection,
      logger: pino({ level: "silent" }),
      deliver,
      markNotification: () => Promise.reject(new Error("the database is restarting")),
    });
    try {
      const done = new Promise((resolve, reject) => worker.on("completed", resolve).on("failed", reject));
      await enqueueMail(redis, {
        kind: "notification",
        notificationId: "n2",
        email: email("ok@example.com"),
      });
      await done;
      expect(provider.send).toHaveBeenCalledTimes(1);
    } finally {
      await worker.close();
      connection.disconnect();
    }
  });
});

describe("old records", () => {
  const command = async (over: Partial<typeof commands.$inferInsert>, daysAgo: number) => {
    const at = new Date(Date.now() - daysAgo * DAY);
    const [c] = await db
      .insert(commands)
      .values({
        edgeId,
        repeaterId,
        kind: "cli",
        operations: [],
        origin: "user",
        requestedBy: ownerId,
        status: "succeeded",
        queuedAt: at,
        completedAt: at,
        settledAt: at,
        ...over,
      })
      .returning();
    return c!.id;
  };

  it("go after their time, except what settings history refers to", async () => {
    const telemetry = { kind: "telemetry", origin: "scheduler", requestedBy: null } as const;
    const [change] = await db
      .insert(configChangeSets)
      .values({ repeaterId, requestedBy: ownerId, changes: [], status: "applied" })
      .returning();
    const read = await command({ kind: "config.read" }, 400);
    await db
      .insert(configSnapshots)
      .values({ repeaterId, technology: "meshcore", config: {}, source: "read", commandId: read });
    const kept = [
      read,
      await command({ kind: "config.apply", changeSetId: change!.id }, 400),
      await command({}, 300),
      await command(telemetry, 5),
      await command({ kind: "telemetry" }, 30), // someone asked for it
      await command({ status: "queued", completedAt: null, settledAt: null }, 400),
      await command({ settledAt: null }, 400), // still to be followed up
    ];
    const old = [await command({}, 400), await command(telemetry, 8)];
    await db.insert(emailDeliveries).values([
      {
        kind: "notification",
        toEmail: "then@example.com",
        status: "sent",
        createdAt: new Date(Date.now() - 91 * DAY),
      },
      { kind: "notification", toEmail: "now@example.com", status: "sent" },
    ]);
    // More than one batch.
    await db.execute(sql`
      INSERT INTO commands (edge_id, repeater_id, kind, operations, origin, status, completed_at, settled_at)
      SELECT ${edgeId}, ${repeaterId}, 'telemetry', '[]', 'scheduler', 'succeeded', now() - interval '20 days', now()
      FROM generate_series(1, ${PRUNE_BATCH + 10})`);

    expect(await pruneRecords(db, KEEP_DAYS)).toEqual({
      telemetryCommands: PRUNE_BATCH + 11,
      commands: 1,
      emails: 1,
    });
    const left = (await db.select({ id: commands.id }).from(commands)).map((c) => c.id);
    expect(left.sort()).toEqual([...kept].sort());
    expect(left).not.toEqual(expect.arrayContaining(old));
    expect(await deliveries("then@example.com")).toEqual([]);
    expect(await deliveries("now@example.com")).toHaveLength(1);
    await db.delete(commands).where(inArray(commands.id, kept));
  });

  it("are found by the sweeper's index, however many finished commands there are", async () => {
    await db.execute(sql`
      INSERT INTO commands (edge_id, repeater_id, kind, operations, origin, status, completed_at, settled_at)
      SELECT ${edgeId}, ${repeaterId}, 'telemetry', '[]', 'scheduler', 'succeeded', now(), now()
      FROM generate_series(1, 5000)`);
    await db.execute(sql`ANALYZE commands`);
    const plan = await db.execute(
      sql`EXPLAIN SELECT id FROM commands WHERE status IN ('queued', 'sent', 'acked') ORDER BY queued_at`,
    );
    expect(JSON.stringify(plan.rows)).toContain("commands_open_idx");
  });
});

describe("a repeater's battery type", () => {
  const alert = async () =>
    (await db.select().from(alertStates).where(eq(alertStates.resourceId, repeaterId)))[0]?.active;
  const ctx = () => ({ db, redis, userId: ownerId });

  it("ends an alert its voltage does not deserve, and is audited", async () => {
    await db
      .insert(telemetrySamples)
      .values({ repeaterId, collectedAt: new Date(), outcome: "ok", batteryMv: 3300 });
    await batteryReading({ db, redis }, { id: repeaterId, name: "Hilltop" }, 5, 20);
    expect(await alert()).toBe(true);
    await setBattery(ctx(), repeaterId, "lifepo4");
    expect(await alert()).toBe(false);
    // Back to lithium-ion, the same voltage is nearly empty; without a battery there is no alert.
    await setBattery(ctx(), repeaterId, "li_ion");
    expect(await alert()).toBe(true);
    await setBattery(ctx(), repeaterId, "none");
    expect(await alert()).toBe(false);
    const audited = await db
      .select({ details: auditEvents.details })
      .from(auditEvents)
      .where(eq(auditEvents.action, "repeater.battery_changed"))
      .orderBy(auditEvents.id);
    expect(audited.map((a) => a.details.battery)).toEqual(["lifepo4", "li_ion", "none"]);
  });

  it("is not for those who may not change settings", async () => {
    const stranger = randomUUID();
    await db.insert(users).values({ id: stranger, name: "S", email: "s@example.com", username: "s" });
    await expect(setBattery({ ...ctx(), userId: stranger }, repeaterId, "li_ion")).rejects.toThrow();
  });
});

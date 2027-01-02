// Neighbor tables: the daily schedule apart from telemetry's, explicit gaps, snapshots that a
// follow-up completes from where a read stopped, and matching neighbors to known nodes.
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import {
  commands,
  configSnapshots,
  createDatabase,
  discoveredNodes,
  edges,
  grants,
  neighbourSnapshots,
  radios,
  repeaters,
  users,
  type Database,
} from "@atalaya/db";
import { runMigrations } from "@atalaya/db/migrate";
import { startTestDatabase } from "@atalaya/db/testing";
import { and, desc, eq } from "drizzle-orm";
import { Redis } from "ioredis";
import { GenericContainer, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { keys } from "@/server/gateway/bus";
import {
  FOLLOW_UPS,
  neighboursQueue,
  offsetFor,
  reconcileNeighbourSchedules,
  schedulerId,
} from "@/server/jobs/neighbours";
import { offsetFor as telemetryOffsetFor, scheduleTelemetry, telemetryQueue } from "@/server/jobs/telemetry";
import {
  collectNeighbours,
  latestNeighbours,
  mergeNeighbours,
  recordNeighbours,
} from "@/server/services/neighbours";
import { onRepeaterCommandFinished } from "@/server/services/repeaters";

let pg: StartedPostgreSqlContainer;
let redisC: StartedTestContainer;
let db: Database;
let redis: Redis;
let ownerId: string;
let edgeId: string;
let radioId: string;

const key = (prefix: string) => (prefix + randomUUID().replace(/-/g, "")).padEnd(64, "0").slice(0, 64);

async function addRepeater(
  name: string,
  opts: { status?: string; enabled?: boolean; publicKey?: string } = {},
) {
  const [r] = await db
    .insert(repeaters)
    .values({
      ownerId,
      radioId,
      technology: "meshcore",
      publicKey: opts.publicKey ?? key("ee"),
      name,
      status: opts.status ?? "ready",
      neighboursEnabled: opts.enabled ?? true,
      firmwareVersion: "1.17.1",
    })
    .returning();
  return r!;
}

const PAGED = [
  { kind: "login", role: "admin" },
  { kind: "neighbours", pageSize: 8, prefixBytes: 4 },
];

/** A finished neighbors command, as the edge reports it. */
async function finished(
  repeaterId: string,
  read: { offset?: number; rows?: [string, number, number][]; total?: number; complete?: boolean } | null,
  opts: { status?: string; at?: Date } = {},
) {
  const offset = read?.offset ?? 0;
  const ops = [PAGED[0], { ...PAGED[1], ...(offset ? { offset } : {}) }];
  const results = read
    ? [
        { index: 0, ok: true, data: { role: "admin" } },
        {
          index: 1,
          ok: true,
          data: {
            total: read.total ?? read.rows?.length ?? 0,
            offset,
            rows: (read.rows ?? []).map(([prefix, heardSecsAgo, snr]) => ({ prefix, heardSecsAgo, snr })),
            complete: read.complete ?? true,
            pages: 1,
            source: "binary",
            ...(read.complete === false ? { stoppedCode: "timeout", stoppedError: "No reply." } : {}),
          },
        },
      ]
    : [
        { index: 0, ok: true, data: { role: "admin" } },
        { index: 1, ok: false, code: "timeout", error: "No reply to the neighbors request." },
      ];
  const [cmd] = await db
    .insert(commands)
    .values({
      repeaterId,
      edgeId,
      radioId,
      kind: "neighbours",
      operations: ops,
      status: opts.status ?? (read ? "succeeded" : "failed"),
      origin: "scheduler",
      completedAt: opts.at ?? new Date(),
      result: { results },
    } as typeof commands.$inferInsert)
    .returning();
  return cmd!;
}

const snapshots = (repeaterId: string) =>
  db
    .select()
    .from(neighbourSnapshots)
    .where(eq(neighbourSnapshots.repeaterId, repeaterId))
    .orderBy(desc(neighbourSnapshots.collectedAt));

const followUps = async (repeaterId: string) =>
  (await neighboursQueue(redis).getDelayed()).filter(
    (j) => j.name === "follow-up" && j.data.repeaterId === repeaterId,
  );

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
    .values({ ownerId, name: "Edge", keyPrefix: "p", keyHash: randomUUID(), protocolVersion: 5 })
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
      transportConfig: { kind: "simulated", seed: "n" },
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

describe("the schedule", () => {
  it("spreads repeaters across the day, apart from their telemetry reads", () => {
    const day = 86_400_000;
    const ids = Array.from({ length: 200 }, () => randomUUID());
    const offsets = ids.map((id) => offsetFor(id));
    expect(offsets.every((o) => o >= 0 && o < day)).toBe(true);
    expect(new Set(offsets.map((o) => Math.floor(o / (day / 6)))).size).toBe(6);
    expect(offsetFor(ids[0]!)).toBe(offsets[0]);
    // Not the telemetry hash: the two reads of a repeater do not line up.
    expect(
      ids.filter((id) => offsetFor(id, 3_600_000) === telemetryOffsetFor(id, 3_600_000)).length,
    ).toBeLessThan(3);
  });

  it("schedules trusted repeaters that read neighbors, and never touches telemetry's schedulers", async () => {
    const a = await addRepeater("Alpha");
    const b = await addRepeater("Bravo", { status: "partial" });
    await addRepeater("Untrusted", { status: "untrusted" });
    const off = await addRepeater("Off", { enabled: false });
    await scheduleTelemetry(redis, { id: a.id, telemetryIntervalMin: 60 });
    expect(await reconcileNeighbourSchedules(db, redis)).toEqual({
      added: 2,
      changed: 0,
      kept: 0,
      removed: 0,
    });
    const ids = (await neighboursQueue(redis).getJobSchedulers(0, -1)).map((s) => s.key ?? s.id).sort();
    expect(ids).toEqual([a, b].map((r) => schedulerId(r.id)).sort());
    expect(ids).not.toContain(schedulerId(off.id));
    expect(await reconcileNeighbourSchedules(db, redis)).toMatchObject({ added: 0, kept: 2 });
    // Telemetry's scheduler is still there.
    expect((await telemetryQueue(redis).getJobSchedulers(0, -1)).length).toBe(1);
    await db.update(repeaters).set({ neighboursEnabled: false }).where(eq(repeaters.id, b.id));
    expect(await reconcileNeighbourSchedules(db, redis)).toMatchObject({ removed: 1, kept: 1 });
    await db.update(repeaters).set({ neighboursEnabled: false }).where(eq(repeaters.id, a.id));
    await reconcileNeighbourSchedules(db, redis);
    await telemetryQueue(redis).removeJobScheduler(`telemetry:${a.id}`);
  });
});

describe("collection", () => {
  it("records an offline edge or radio as a gap instead of asking", async () => {
    const rep = await addRepeater("Gap");
    expect(await collectNeighbours(db, redis, rep.id)).toBe("edge_offline");
    await redis.set(keys.edgeOwner(edgeId), "replica-x");
    expect(await collectNeighbours(db, redis, rep.id)).toBe("radio_offline");
    await redis.del(keys.edgeOwner(edgeId));
    expect((await snapshots(rep.id)).map((s) => s.outcome).sort()).toEqual(["edge_offline", "radio_offline"]);
    expect(await db.select().from(commands).where(eq(commands.repeaterId, rep.id))).toEqual([]);
  });

  it("asks for the paged read through a new edge, and the CLI through an old one", async () => {
    const rep = await addRepeater("Planned");
    await redis.set(keys.edgeOwner(edgeId), "replica-x");
    await db.update(radios).set({ linkStatus: "connected" }).where(eq(radios.id, radioId));
    try {
      expect(await collectNeighbours(db, redis, rep.id)).toBe("sent");
      // One on its way is not doubled.
      expect(await collectNeighbours(db, redis, rep.id)).toBe("busy");
      await db.update(commands).set({ status: "cancelled" }).where(eq(commands.repeaterId, rep.id));
      await db.update(edges).set({ protocolVersion: 4 }).where(eq(edges.id, edgeId));
      expect(await collectNeighbours(db, redis, rep.id)).toBe("sent");
      const sent = await db
        .select()
        .from(commands)
        .where(and(eq(commands.repeaterId, rep.id), eq(commands.kind, "neighbours")))
        .orderBy(commands.queuedAt);
      const steps = sent.map((c) => (c.operations as { kind: string }[])[1]);
      expect(steps[0]).toEqual({ kind: "neighbours", pageSize: 8, prefixBytes: 4 });
      expect(steps[1]).toMatchObject({ kind: "cli", command: "neighbors" });
      // The walk retries each page itself: no step retry on it.
      expect(steps[0]).not.toHaveProperty("retry");
    } finally {
      await db.update(edges).set({ protocolVersion: 5 }).where(eq(edges.id, edgeId));
      await db.update(radios).set({ linkStatus: "disconnected" }).where(eq(radios.id, radioId));
      await db.update(commands).set({ status: "cancelled" }).where(eq(commands.repeaterId, rep.id));
      await redis.del(keys.edgeOwner(edgeId));
    }
  });
});

describe("snapshots", () => {
  it("keeps a complete read, with when each neighbor was heard", async () => {
    const rep = await addRepeater("Complete");
    const at = new Date("2026-12-21T12:00:00Z");
    const cmd = await finished(
      rep.id,
      {
        rows: [
          ["1ced2be4", 60, 11],
          ["abcdef31", 3600, -1.75],
        ],
      },
      { at },
    );
    expect(await recordNeighbours(db, cmd.id)).toEqual({ outcome: "ok", complete: true, nextOffset: 2 });
    const [s] = await snapshots(rep.id);
    expect(s).toMatchObject({ outcome: "ok", complete: true, total: 2, source: "binary" });
    expect(s!.neighbours).toEqual([
      { prefix: "1ced2be4", heardAt: "2026-12-21T11:59:00.000Z", snr: 11 },
      { prefix: "abcdef31", heardAt: "2026-12-21T11:00:00.000Z", snr: -1.75 },
    ]);
  });

  it("completes a read that stopped part-way with a follow-up from the missing page", async () => {
    const rep = await addRepeater("Resumed");
    const first = await finished(rep.id, {
      total: 3,
      complete: false,
      rows: [
        ["11111111", 10, 3],
        ["22222222", 20, -2],
      ],
    });
    await onRepeaterCommandFinished(db, redis, first.id);
    let [s] = await snapshots(rep.id);
    expect(s).toMatchObject({ complete: false, total: 3, error: "No reply." });
    const queued = await followUps(rep.id);
    expect(queued).toHaveLength(1);
    expect(queued[0]!.data).toEqual({ repeaterId: rep.id, offset: 2 });
    expect(queued[0]!.opts.delay).toBe(10 * 60_000);
    // The follow-up reads the rest into the same snapshot; one neighbor was heard again since.
    const rest = await finished(rep.id, {
      offset: 2,
      total: 3,
      rows: [
        ["33333333", 30, 8],
        ["11111111", 1, 4],
      ],
    });
    await onRepeaterCommandFinished(db, redis, rest.id);
    const all = await snapshots(rep.id);
    expect(all).toHaveLength(1);
    s = all[0];
    expect(s).toMatchObject({ complete: true, total: 3, commandId: rest.id, error: null });
    expect(s!.neighbours.map((n) => n.prefix).sort()).toEqual(["11111111", "22222222", "33333333"]);
    expect(s!.neighbours.find((n) => n.prefix === "11111111")!.snr).toBe(4);
    expect(await followUps(rep.id)).toHaveLength(1);
    for (const j of await followUps(rep.id)) await j.remove();
  });

  it("follows a failed read up three times, then waits for the next day", async () => {
    const rep = await addRepeater("Silent");
    const failed = await finished(rep.id, null);
    await onRepeaterCommandFinished(db, redis, failed.id);
    // A repeated finish of the same command queues nothing more.
    await onRepeaterCommandFinished(db, redis, failed.id);
    expect(await followUps(rep.id)).toHaveLength(1);
    expect((await followUps(rep.id))[0]!.data).toEqual({ repeaterId: rep.id });
    for (let i = 0; i < 3; i++) await onRepeaterCommandFinished(db, redis, (await finished(rep.id, null)).id);
    expect(await followUps(rep.id)).toHaveLength(FOLLOW_UPS);
    expect((await snapshots(rep.id)).every((s) => s.outcome === "timeout" && s.neighbours.length === 0)).toBe(
      true,
    );
    for (const j of await followUps(rep.id)) await j.remove();
  });

  it("leaves the unfinished snapshot as it is when a resume reads nothing", async () => {
    const rep = await addRepeater("Stalled");
    await recordNeighbours(
      db,
      (await finished(rep.id, { total: 9, complete: false, rows: [["44444444", 5, 1]] })).id,
    );
    const r = await recordNeighbours(db, (await finished(rep.id, null, { status: "timeout" })).id);
    // A failure from offset 0 writes its own row; a failed resume (offset 1) would not.
    expect(r).toMatchObject({ outcome: "timeout", complete: false, nextOffset: 0 });
    const resume = await db
      .insert(commands)
      .values({
        repeaterId: rep.id,
        edgeId,
        radioId,
        kind: "neighbours",
        operations: [PAGED[0], { ...PAGED[1], offset: 1 }],
        status: "failed",
        origin: "scheduler",
        completedAt: new Date(),
        result: {
          results: [
            { index: 0, ok: true },
            { index: 1, ok: false, code: "timeout", error: "late" },
          ],
        },
      } as typeof commands.$inferInsert)
      .returning();
    expect(await recordNeighbours(db, resume[0]!.id)).toEqual({
      outcome: "timeout",
      complete: false,
      nextOffset: 1,
    });
    const unfinished = (await snapshots(rep.id)).filter((s) => s.outcome === "ok");
    expect(unfinished).toHaveLength(1);
    expect(unfinished[0]).toMatchObject({ complete: false, error: "late" });
    expect(unfinished[0]!.neighbours).toHaveLength(1);
  });

  it("merges by prefix, the latest sighting winning, newest first", () => {
    const merged = mergeNeighbours(
      [
        { prefix: "a", heardAt: "2026-12-21T10:00:00Z", snr: 1 },
        { prefix: "b", heardAt: "2026-12-21T09:00:00Z", snr: 2 },
      ],
      [{ prefix: "a", heardAt: "2026-12-21T11:00:00Z", snr: 3 }],
    );
    expect(merged).toEqual([
      { prefix: "a", heardAt: "2026-12-21T11:00:00Z", snr: 3 },
      { prefix: "b", heardAt: "2026-12-21T09:00:00Z", snr: 2 },
    ]);
  });
});

describe("matching neighbors to nodes", () => {
  it("names and places them from repeaters and contacts, as far as the viewer may see", async () => {
    const rep = await addRepeater("Center");
    const managed = await addRepeater("Managed Tower", { publicKey: key("aaaa0001") });
    const [snap] = await db
      .insert(configSnapshots)
      .values({
        repeaterId: managed.id,
        technology: "meshcore",
        source: "read",
        config: { values: { lat: 30.0, lon: -97.9 }, fields: {} },
      })
      .returning();
    await db.update(repeaters).set({ currentSnapshotId: snap!.id }).where(eq(repeaters.id, managed.id));
    const contact = (publicKey: string, name: string, lat: number, lon: number) => ({
      radioId,
      publicKey,
      name,
      nodeType: "repeater",
      details: { lat, lon },
    });
    await db.insert(discoveredNodes).values([
      // The managed repeater's own contact: one node, not two.
      contact(managed.publicKey, "Tower (advert)", 31, -98),
      contact(key("bbbb0002"), "Hill Repeater", 30.1, -97.8),
      contact(key("cccc0003"), "No Place", 0, 0),
      // Named by its key: the radio never got a name for it.
      contact(`dddd0004${"0".repeat(56)}`, "dddd0004", 30.2, -97.7),
      contact(key("eeee0005"), "Twin A", 30.3, -97.6),
      contact(key("eeee0005"), "Twin B", 30.4, -97.5),
    ]);
    const at = new Date();
    await recordNeighbours(
      db,
      (
        await finished(
          rep.id,
          {
            rows: [
              ["aaaa0001", 10, 9],
              ["bbbb0002", 20, 2],
              ["cccc0003", 30, -7],
              ["dddd0004", 40, 0],
              ["eeee0005", 50, 1],
              ["ffff0006", 60, -3],
            ],
          },
          { at },
        )
      ).id,
    );
    const view = await latestNeighbours(db, ownerId, rep);
    const by = Object.fromEntries(view.snapshot!.neighbours.map((n) => [n.prefix, n]));
    expect(by.aaaa0001).toMatchObject({ name: "Managed Tower", lat: 30, lon: -97.9, repeaterId: managed.id });
    expect(by.bbbb0002).toMatchObject({ name: "Hill Repeater", lat: 30.1, lon: -97.8, repeaterId: null });
    expect(by.cccc0003).toMatchObject({ name: "No Place", lat: null, lon: null });
    expect(by.dddd0004).toMatchObject({ known: true, name: null, lat: 30.2 });
    expect(by.eeee0005).toMatchObject({ known: false, lat: null, ambiguous: ["Twin A", "Twin B"] });
    expect(by.ffff0006).toMatchObject({ known: false, name: null, lat: null, ambiguous: [] });

    // Someone shared only the center repeater may not place the owner's tower, not even by its advert.
    const viewer = randomUUID();
    await db.insert(users).values({ id: viewer, name: "Viewer", email: "v@example.com", username: "v" });
    await db
      .insert(grants)
      .values({ userId: viewer, resourceType: "repeater", resourceId: rep.id, role: "viewer" });
    const theirs = await latestNeighbours(db, viewer, rep);
    const tower = theirs.snapshot!.neighbours.find((n) => n.prefix === "aaaa0001")!;
    expect(tower).toMatchObject({ restricted: true, name: null, lat: null, repeaterId: null });
    expect(theirs.snapshot!.neighbours.find((n) => n.prefix === "bbbb0002")).toMatchObject({
      name: "Hill Repeater",
    });
  });

  it("shows the newest good table, and a newer failed attempt beside it", async () => {
    const rep = await addRepeater("Attempts");
    await recordNeighbours(
      db,
      (await finished(rep.id, { rows: [["12345678", 5, 1]] }, { at: new Date(Date.now() - 60_000) })).id,
    );
    await recordNeighbours(db, (await finished(rep.id, null)).id);
    const view = await latestNeighbours(db, ownerId, rep);
    expect(view.snapshot?.neighbours).toHaveLength(1);
    expect(view.lastAttempt?.outcome).toBe("timeout");
  });
});

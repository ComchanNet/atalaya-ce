// What becomes of a command when something goes wrong around it: the edge is away, the result
// comes late, the follow-up fails, or the replica holding the edge disappears. The edge here is a
// bare WebSocket, so the test decides what it answers and when.
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import {
  auditEvents,
  commands,
  configChangeSets,
  configSnapshots,
  createDatabase,
  discoveredNodes,
  edges,
  radios,
  repeaters,
  telemetrySamples,
  users,
  type Database,
} from "@atalaya/db";
import { runMigrations } from "@atalaya/db/migrate";
import { startTestDatabase } from "@atalaya/db/testing";
import {
  EDGE_WS_PATH,
  encode,
  COMPUTER_EDGE_PROTOCOL_VERSION,
  type MessageType,
  type OperationResult,
  type Payload,
} from "@atalaya/protocol";
import { and, eq, sql } from "drizzle-orm";
import { Redis } from "ioredis";
import pino from "pino";
import { GenericContainer, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { keys } from "@/server/gateway/bus";
import { createGateway, MAX_NODES_PER_RADIO, type Gateway } from "@/server/gateway/gateway";
import { sealKeyFrom } from "@/server/secrets";
import { runCli } from "@/server/services/cli";
import * as cfg from "@/server/services/config";
import * as svc from "@/server/services/edges";
import * as reps from "@/server/services/repeaters";
import { collectTelemetry } from "@/server/services/telemetry";

const sealKey = sealKeyFrom("integration-test-secret-integration-test-secret");
let pg: StartedPostgreSqlContainer;
let redisC: StartedTestContainer;
let db: Database;
let redis: Redis;
let sub: Redis;
let gateway: Gateway;
let server: Server;
let url: string;
let ctx: svc.Ctx;

async function waitFor<T>(fn: () => Promise<T | undefined | null | false>, ms = 12_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 25));
  }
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
  const userId = randomUUID();
  await db.insert(users).values({ id: userId, name: "Operator", email: "op@example.com", username: "op" });
  ctx = { db, redis, userId, sealKey };
  sub = redis.duplicate();
  gateway = createGateway({ db, redis, subscriber: sub, logger: pino({ level: "silent" }), sealKey });
  server = createServer((_req, res) => res.writeHead(404).end());
  server.on("upgrade", (req, socket, head) => void gateway.handleUpgrade(req, socket, head));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}${EDGE_WS_PATH}`;
});

afterAll(async () => {
  await gateway?.close();
  server?.close();
  sub?.disconnect();
  await db?.$client.end();
  redis?.disconnect();
  await Promise.all([pg?.stop(), redisC?.stop()]);
});

/** An edge that says hello and then only what the test tells it to. */
async function connect(key: string, edgeId: string) {
  const ws = new WebSocket(url, { headers: { authorization: `Bearer ${key}` } });
  const got: { type: MessageType; payload: unknown }[] = [];
  ws.on("message", (d) => got.push(JSON.parse(String(d))));
  await new Promise<void>((resolve) => ws.on("open", () => resolve()));
  const send = <T extends MessageType>(type: T, payload: Payload<T>) => ws.send(encode(type, payload));
  send("hello", {
    protocolVersion: COMPUTER_EDGE_PROTOCOL_VERSION,
    agentVersion: "test",
    technologies: ["meshcore"],
    serialPorts: [],
    radioSetVersion: 0,
  });
  await waitFor(async () => got.some((m) => m.type === "welcome"));
  return {
    send,
    raw: (frame: string) => ws.send(frame),
    received: () =>
      got.filter((m) => m.type === "received").map((m) => (m.payload as Payload<"received">).id),
    requests: () =>
      got.filter((m) => m.type === "cmd.request").map((m) => m.payload as Payload<"cmd.request">),
    async close() {
      ws.close();
      await waitFor(async () => !(await redis.get(keys.edgeOwner(edgeId))));
    },
  };
}

const VALUES: Record<string, string> = { "get tx": "> 20", "get repeat": "> on", ver: "v1.19.0 (Build: x)" };

/** A repeater whose settings were read, behind a radio its edge reports as connected. */
async function site(name: string) {
  const { edge, key } = await svc.createEdge(ctx, name);
  const [radio] = await db
    .insert(radios)
    .values({
      ownerId: ctx.userId,
      edgeId: edge.id,
      name,
      technology: "meshcore",
      transport: "simulated",
      transportConfig: { kind: "simulated", seed: name, repeaters: 1 },
      status: "active",
      linkStatus: "connected",
      selfPublicKey: randomUUID().replaceAll("-", "").repeat(2),
    })
    .returning();
  const [rep] = await db
    .insert(repeaters)
    .values({
      ownerId: ctx.userId,
      radioId: radio!.id,
      technology: "meshcore",
      publicKey: randomUUID().replaceAll("-", "").repeat(2),
      name,
      firmwareVersion: "1.19.0",
      status: "ready",
    })
    .returning();
  const [snap] = await db
    .insert(configSnapshots)
    .values({
      repeaterId: rep!.id,
      technology: "meshcore",
      source: "read",
      // Before anything the tests do, including what they age.
      capturedAt: new Date(Date.now() - 86_400_000),
      config: {
        values: { tx: 20, repeat: true },
        fields: { tx: { status: "ok" }, repeat: { status: "ok" } },
        complete: true,
      },
    })
    .returning();
  await db.update(repeaters).set({ currentSnapshotId: snap!.id }).where(eq(repeaters.id, rep!.id));
  return { edge, key, radio: radio!, id: rep!.id, snapshotId: snap!.id };
}

const repeater = async (id: string) => (await db.select().from(repeaters).where(eq(repeaters.id, id)))[0]!;
const command = async (id: string) => (await db.select().from(commands).where(eq(commands.id, id)))[0]!;
const changeSet = async (id: string) =>
  (await db.select().from(configChangeSets).where(eq(configChangeSets.id, id)))[0]!;
const snapshots = (id: string) => db.select().from(configSnapshots).where(eq(configSnapshots.repeaterId, id));
const currentValues = async (id: string) => {
  const { currentSnapshotId } = await repeater(id);
  const [s] = await db.select().from(configSnapshots).where(eq(configSnapshots.id, currentSnapshotId!));
  return (s!.config as unknown as reps.SnapshotConfig).values;
};

/** Every step answered, with `values` read back. */
const answers = (req: { operations: unknown[] }, values: Record<string, string> = {}): OperationResult[] =>
  (req.operations as { kind: string; command?: string; expect?: string }[]).map((op, index) => ({
    index,
    ok: true,
    durationMs: 1,
    data:
      op.kind !== "cli"
        ? { role: "admin" }
        : op.expect === "ok"
          ? "OK"
          : ({ ...VALUES, ...values }[op.command!] ?? "> 0"),
  }));

/** As if `minutes` had passed for one command. */
const age = (id: string, minutes: number) =>
  db.execute(sql`
    UPDATE commands SET queued_at = queued_at - make_interval(mins => ${minutes}),
      sent_at = sent_at - make_interval(mins => ${minutes}) WHERE id = ${id}`);

/**
 * The same for a command the edge has received. The server records when it sent a command just after
 * sending it, which would undo the aging if it came later.
 */
async function ageSent(id: string, minutes: number) {
  await waitFor(async () => (await command(id)).sentAt);
  await age(id, minutes);
}

describe("a command nobody took", () => {
  it("expires while the edge is away, and lets go of the repeater", async () => {
    const s = await site("away");
    const read = await reps.readConfig(ctx, s.id);
    const reading = await reps.requestTelemetry(ctx, s.id);
    expect((await repeater(s.id)).status).toBe("reading");
    await age(read.command.id, 10);
    await age(reading.command.id, 10);

    const done = await waitFor(async () => {
      const c = await command(read.command.id);
      return c.settledAt ? c : null;
    });
    expect(done).toMatchObject({ status: "timeout", sentAt: null });
    expect(done.error).toMatch(/edge was offline/);
    expect((await repeater(s.id)).status).toBe("read_failed");

    // It says nothing about the repeater, which was never asked.
    await waitFor(async () => (await command(reading.command.id)).settledAt);
    const samples = await db.select().from(telemetrySamples).where(eq(telemetrySamples.repeaterId, s.id));
    expect(samples.map((x) => x.outcome)).toEqual(["edge_offline"]);

    // Both work again once the edge is back.
    const edge = await connect(s.key, s.edge.id);
    expect(await collectTelemetry(db, redis, s.id)).toBe("sent");
    await redis.del(...(await redis.keys("*cooldown*")));
    await reps.readConfig(ctx, s.id);
    // Counted by command: one asked for while the server resends what waited can arrive twice.
    await waitFor(async () => new Set(edge.requests().map((r) => r.commandId)).size === 2);
    await edge.close();
  }, 40_000);
});

describe("a result after the server gave up", () => {
  it("still corrects a settings change that went through", async () => {
    const s = await site("late");
    const edge = await connect(s.key, s.edge.id);
    const change = await cfg.applyConfig(ctx, s.id, {
      baseSnapshotId: s.snapshotId,
      values: { tx: "17" },
      confirm: "late",
    });
    if (!change.ok) throw new Error("refused");
    const [req] = await waitFor(async () => (edge.requests().length ? edge.requests() : null));
    await ageSent(req!.commandId, 10);
    await waitFor(async () => (await command(req!.commandId)).settledAt);
    expect((await changeSet(change.changeSetId)).status).toBe("failed");
    expect(await currentValues(s.id)).toMatchObject({ tx: 20 });

    const result = {
      commandId: req!.commandId,
      status: "succeeded" as const,
      results: answers(req!, { "get tx": "> 17" }),
    };
    edge.send("cmd.result", result);
    await waitFor(async () => (await changeSet(change.changeSetId)).status === "applied");
    await waitFor(async () => (await command(req!.commandId)).settledAt);
    expect(await currentValues(s.id)).toMatchObject({ tx: 17, repeat: true });
    // Taken once: the edge may send it again.
    edge.send("cmd.result", { ...result, status: "failed" });
    await edge.close();
    expect((await command(req!.commandId)).status).toBe("succeeded");
    expect(await snapshots(s.id)).toHaveLength(2);
  }, 40_000);

  it("does not put old values over a newer read", async () => {
    const s = await site("older");
    const edge = await connect(s.key, s.edge.id);
    const { command: read } = await reps.readConfig(ctx, s.id);
    const [req] = await waitFor(async () => (edge.requests().length ? edge.requests() : null));
    await ageSent(read.id, 10);
    await waitFor(async () => (await command(read.id)).settledAt);
    await redis.del(...(await redis.keys("*cooldown*")));
    const { command: again } = await reps.readConfig(ctx, s.id);
    const next = await waitFor(async () => edge.requests().find((r) => r.commandId === again.id));
    edge.send("cmd.result", {
      commandId: again.id,
      status: "succeeded",
      results: answers(next, { "get tx": "> 11" }),
    });
    await waitFor(async () => (await command(again.id)).settledAt);
    expect(await currentValues(s.id)).toMatchObject({ tx: 11 });

    edge.send("cmd.result", {
      commandId: read.id,
      status: "succeeded",
      results: answers(req!, { "get tx": "> 5" }),
    });
    await waitFor(async () => (await command(read.id)).status === "succeeded");
    await waitFor(async () => (await command(read.id)).settledAt);
    expect(await currentValues(s.id)).toMatchObject({ tx: 11 });
    await edge.close();
  }, 40_000);
});

describe("a follow-up that fails", () => {
  it("runs again, once, and does not hold up the others", async () => {
    const [bad, good] = [await site("bad"), await site("good")];
    const ids: string[] = [];
    for (const s of [bad, good]) {
      const { command: c } = await reps.readConfig(ctx, s.id);
      ids.push(c.id);
    }
    // Any write to this one repeater fails until the trigger is gone.
    await db.execute(
      sql.raw(`
      CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
      CREATE TRIGGER refuse BEFORE UPDATE ON repeaters FOR EACH ROW WHEN (OLD.id = '${bad.id}') EXECUTE FUNCTION refuse();`),
    );
    await db.execute(
      sql`UPDATE commands SET queued_at = queued_at - interval '10 minutes' WHERE id IN (${ids[0]}, ${ids[1]})`,
    );
    await waitFor(async () => (await repeater(good.id)).status === "read_failed");
    await waitFor(async () => (await command(ids[0]!)).status === "timeout");
    expect(await command(ids[0]!)).toMatchObject({ settledAt: null });
    expect((await repeater(bad.id)).status).toBe("reading");

    await db.execute(sql.raw("DROP TRIGGER refuse ON repeaters"));
    // A minute later, for the sweeper.
    await db.execute(
      sql`UPDATE commands SET completed_at = completed_at - interval '1 minute' WHERE id = ${ids[0]}`,
    );
    await redis.del(`atalaya:lock:settle:${ids[0]}`);
    await waitFor(async () => (await command(ids[0]!)).settledAt);
    expect((await repeater(bad.id)).status).toBe("read_failed");
  }, 40_000);

  it("adds no second snapshot or audit entry when it runs twice", async () => {
    const s = await site("twice");
    const edge = await connect(s.key, s.edge.id);
    const change = await cfg.applyConfig(ctx, s.id, {
      baseSnapshotId: s.snapshotId,
      values: { tx: "15" },
      confirm: "twice",
    });
    if (!change.ok) throw new Error("refused");
    const [req] = await waitFor(async () => (edge.requests().length ? edge.requests() : null));
    edge.send("cmd.result", {
      commandId: req!.commandId,
      status: "succeeded",
      results: answers(req!, { "get tx": "> 15" }),
    });
    await waitFor(async () => (await command(req!.commandId)).settledAt);
    await reps.onRepeaterCommandFinished(db, redis, req!.commandId);
    expect(await snapshots(s.id)).toHaveLength(2);
    const entries = await db
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.resourceId, s.id), eq(auditEvents.action, "config.change_finished")));
    expect(entries).toHaveLength(1);
    await edge.close();
  }, 40_000);
});

describe("a settings change sent again", () => {
  it("keeps its lock for another full timeout", async () => {
    const s = await site("lock");
    const first = await connect(s.key, s.edge.id);
    const change = await cfg.applyConfig(ctx, s.id, {
      baseSnapshotId: s.snapshotId,
      values: { tx: "14" },
      confirm: "lock",
    });
    if (!change.ok) throw new Error("refused");
    await waitFor(async () => first.requests().length > 0);
    await first.close();
    await redis.pexpire(cfg.applyLockKey(s.id), 20_000);
    const second = await connect(s.key, s.edge.id);
    await waitFor(async () => second.requests().length > 0);
    expect(await redis.pttl(cfg.applyLockKey(s.id))).toBeGreaterThan(cfg.APPLY_TIMEOUT_MS);
    await second.close();
  }, 40_000);
});

describe("an edge whose replica disappeared", () => {
  it("is marked offline, and one held elsewhere is left alone", async () => {
    const [lost, held] = [await site("lost"), await site("held")];
    const old = new Date(Date.now() - 10 * 60_000);
    for (const s of [lost, held])
      await db.update(edges).set({ status: "online", lastSeenAt: old }).where(eq(edges.id, s.edge.id));
    await redis.set(keys.edgeOwner(held.edge.id), "another-replica:x", "EX", 60);
    const row = async (id: string) => (await db.select().from(edges).where(eq(edges.id, id)))[0]!;
    await waitFor(async () => (await row(lost.edge.id)).status === "offline");
    expect((await row(held.edge.id)).status).toBe("online");
    await waitFor(async () => {
      const [r] = await db.select().from(radios).where(eq(radios.id, lost.radio.id));
      return r!.linkStatus === "disconnected";
    });
  }, 40_000);
});

describe("messages the edge keeps until they are confirmed", () => {
  it("confirms a result once it is handled, again when it comes twice", async () => {
    const s = await site("confirmed");
    const edge = await connect(s.key, s.edge.id);
    const { command: read } = await reps.readConfig(ctx, s.id);
    const [req] = await waitFor(async () => (edge.requests().length ? edge.requests() : null));
    const frame = encode("cmd.result", {
      commandId: read.id,
      status: "succeeded",
      results: answers(req!),
    });
    const { id } = JSON.parse(frame) as { id: string };
    const confirmed = () => edge.received().filter((x) => x === id).length;
    edge.raw(frame);
    await waitFor(async () => confirmed() === 1);
    expect((await command(read.id)).settledAt).not.toBeNull();
    edge.raw(frame);
    await waitFor(async () => confirmed() === 2);
    expect(await snapshots(s.id)).toHaveLength(2);
    await edge.close();
  }, 40_000);

  it("does not store a password an older edge put in its error", async () => {
    const s = await site("leaky");
    const edge = await connect(s.key, s.edge.id);
    const sent = await runCli(ctx, s.id, "password hunter2-NEW", { confirm: "leaky" });
    if (sent.status !== "sent") throw new Error("not sent");
    await waitFor(async () => edge.requests().length > 0);
    const error = 'No reply to "password hunter2-NEW".';
    edge.send("cmd.result", {
      commandId: sent.commandId,
      status: "failed",
      error,
      results: [
        { index: 0, ok: true, data: { role: "admin" }, durationMs: 1 },
        { index: 1, ok: false, code: "timeout", error, durationMs: 1 },
      ],
    });
    await waitFor(async () => (await command(sent.commandId)).settledAt);
    expect((await command(sent.commandId)).error).toBe("No reply.");
    const stored = [
      await db.select().from(commands).where(eq(commands.repeaterId, s.id)),
      await db.select().from(auditEvents).where(eq(auditEvents.resourceId, s.id)),
    ];
    expect(JSON.stringify(stored)).not.toContain("hunter2");
    await edge.close();
  }, 40_000);
});

describe("what one edge can make the server store", () => {
  it("is one progress entry per step of the command", async () => {
    const s = await site("chatty");
    const edge = await connect(s.key, s.edge.id);
    const { command: read } = await reps.readConfig(ctx, s.id);
    const [req] = await waitFor(async () => (edge.requests().length ? edge.requests() : null));
    const report = (index: number, data: string) =>
      edge.send("cmd.progress", { commandId: read.id, result: { index, ok: true, data, durationMs: 1 } });
    for (let i = 0; i < 20; i++) report(1, `try ${i}`);
    report(0, "login");
    report(req!.operations.length, "no such step");
    report(2, "last");
    const progress = await waitFor(async () => {
      const p = ((await command(read.id)).result as { progress?: { index: number; data: string }[] } | null)
        ?.progress;
      return p?.some((x) => x.data === "last") ? p : null;
    });
    expect(progress.map((p) => [p.index, p.data])).toEqual([
      [1, "try 19"],
      [0, "login"],
      [2, "last"],
    ]);
    await edge.close();
  }, 40_000);

  it("is a limited number of heard nodes per radio, the newest ones and those added", async () => {
    const s = await site("crowded");
    const edge = await connect(s.key, s.edge.id);
    const added = (await repeater(s.id)).publicKey;
    const keyOf = (i: number) => i.toString(16).padStart(64, "0");
    const node = (publicKey: string, lastAdvertAt: number) => ({
      publicKey,
      name: "Node",
      type: "repeater" as const,
      lastAdvertAt,
    });
    const at = Date.now() - 86_400_000;
    const nodes = [
      node(added, at - 1000),
      ...Array.from({ length: MAX_NODES_PER_RADIO + 250 }, (_, i) => node(keyOf(i), at + i)),
    ];
    for (let i = 0; i < nodes.length; i += 250)
      edge.send("node.discovered", { radioId: s.radio.id, nodes: nodes.slice(i, i + 250) });
    // The same node twice in one message.
    edge.send("node.discovered", {
      radioId: s.radio.id,
      nodes: [node(keyOf(5000), at + 5000), node(keyOf(5000), at + 5001)],
    });
    const stored = async () =>
      (await db.select().from(discoveredNodes).where(eq(discoveredNodes.radioId, s.radio.id))).map(
        (n) => n.publicKey,
      );
    // The nodes past the limit go just after the new ones are saved, so wait for both.
    const left = await waitFor(async () => {
      const keys = await stored();
      return keys.includes(keyOf(5000)) && keys.length === MAX_NODES_PER_RADIO + 1 ? keys : null;
    });
    expect(left).toContain(added);
    expect(left).toContain(keyOf(MAX_NODES_PER_RADIO + 249));
    expect(left).not.toContain(keyOf(0));
    await edge.close();
  }, 40_000);
});

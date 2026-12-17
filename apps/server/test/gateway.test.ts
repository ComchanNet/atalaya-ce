// Milestone 1 exit criteria, against real Postgres and Redis and the real edge code:
// an edge connects through either of two server replicas, commands round-trip across replicas,
// and revocation disconnects the edge within a second.
import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { commands, createDatabase, discoveredNodes, radios, users, type Database } from "@atalaya/db";
import { runMigrations } from "@atalaya/db/migrate";
import { EDGE_WS_PATH, encode, PROTOCOL_VERSION } from "@atalaya/protocol";
import { eq } from "drizzle-orm";
import { Redis } from "ioredis";
import pino from "pino";
import { GenericContainer, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { ServerConnection } from "../../edge/src/connection";
import { RadioManager, type Send } from "../../edge/src/radio/manager";
import { keys } from "@/server/gateway/bus";
import { createGateway, type Gateway } from "@/server/gateway/gateway";
import * as svc from "@/server/services/edges";

const log = pino({ level: "silent" });
let pg: StartedPostgreSqlContainer;
let redisC: StartedTestContainer;
let db: Database;
let redis: Redis;
const replicas: { gateway: Gateway; server: Server; url: string; sub: Redis }[] = [];
const edgesRunning: { stop(): Promise<void> }[] = [];
let ctx: svc.Ctx;

async function startReplica() {
  const sub = redis.duplicate();
  const gateway = createGateway({ db, redis, subscriber: sub, logger: log });
  const server = createServer((_req, res) => res.writeHead(404).end());
  server.on("upgrade", (req, socket, head) => void gateway.handleUpgrade(req, socket, head));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}${EDGE_WS_PATH}`;
  const replica = { gateway, server, url, sub };
  replicas.push(replica);
  return replica;
}

/** The edge agent's wiring from apps/edge/src/main.ts, minus serial ports and the outbox. */
async function startEdge(url: string, apiKey: string, dataDir?: string) {
  const dir = dataDir ?? (await mkdtemp(join(tmpdir(), "atalaya-edge-it-")));
  const holder: { conn?: ServerConnection } = {};
  const send: Send = (type, payload) => void holder.conn?.sendFrame(encode(type, payload));
  const mgr = new RadioManager({ dataDir: dir, allowedHosts: null, logger: log, send });
  let chain: Promise<unknown> = Promise.resolve();
  const conn = new ServerConnection({
    url,
    apiKey,
    agentVersion: "test",
    logger: log,
    hello: async () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentVersion: "test",
      technologies: ["meshcore"],
      serialPorts: [],
      radioSetVersion: mgr.version,
    }),
    onReady: () => mgr.reportAll(),
    onMessage: (msg) => {
      chain = chain.then(async () => {
        if (msg.type === "radio.sync") send("radio.sync.ack", await mgr.applySync(msg.payload));
        else if (msg.type === "radio.test")
          void mgr.test(msg.payload).then((r) => send("radio.test.result", r));
        else if (msg.type === "cmd.request") mgr.command(msg.payload);
        else if (msg.type === "edge.revoke") await conn.stop("revoked");
      });
    },
  });
  holder.conn = conn;
  conn.start();
  const edge = {
    conn,
    mgr,
    dir,
    async stop() {
      await conn.stop();
      await mgr.stop();
    },
  };
  edgesRunning.push(edge);
  return edge;
}

async function waitFor<T>(fn: () => Promise<T | undefined | null | false>, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 25));
  }
}

const owner = async (edgeId: string) => redis.get(keys.edgeOwner(edgeId));
const radioRow = async (id: string) => (await db.select().from(radios).where(eq(radios.id, id)))[0]!;
const commandRow = async (id: string) => (await db.select().from(commands).where(eq(commands.id, id)))[0]!;

/** Adds a simulated radio through the services (as the UI does), tests and confirms it. */
async function addActiveRadio(edgeId: string, seed: string) {
  const radio = await svc.createRadio(ctx, edgeId, {
    name: seed,
    technology: "meshcore",
    transport: { kind: "simulated", seed, repeaters: 2 },
  });
  expect((await svc.testRadio(ctx, radio.id)).delivered).toBe(true);
  await waitFor(async () => (await radioRow(radio.id)).status === "tested");
  await svc.confirmRadio(ctx, radio.id);
  await waitFor(async () => (await radioRow(radio.id)).linkStatus === "connected");
  const nodes = await waitFor(async () => {
    const rows = await db.select().from(discoveredNodes).where(eq(discoveredNodes.radioId, radio.id));
    return rows.length === 2 ? rows : null;
  });
  return { radio, nodes };
}

beforeAll(async () => {
  [pg, redisC] = await Promise.all([
    new PostgreSqlContainer("timescale/timescaledb:latest-pg17").start(),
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
  ctx = { db, redis, userId };
  await startReplica();
  await startReplica();
});

afterAll(async () => {
  for (const e of edgesRunning) await e.stop().catch(() => undefined);
  for (const r of replicas) {
    await r.gateway.close();
    r.server.close();
    r.sub.disconnect();
  }
  await db?.$client.end();
  redis?.disconnect();
  await Promise.all([pg?.stop(), redisC?.stop()]);
});

describe("edge connectivity across replicas", () => {
  it("rejects a bad key with 401", async () => {
    const status = await new Promise<number>((resolve) => {
      const ws = new WebSocket(replicas[0]!.url, {
        headers: { authorization: `Bearer atl_edge_00000000_${"x".repeat(43)}` },
      });
      ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      ws.on("error", () => undefined);
    });
    expect(status).toBe(401);
  });

  it("connects an edge through each replica and round-trips commands sent from either", async () => {
    const [a, b] = replicas as [(typeof replicas)[0], (typeof replicas)[0]];
    const e1 = await svc.createEdge(ctx, "edge via A");
    const e2 = await svc.createEdge(ctx, "edge via B");
    await startEdge(a.url, e1.key);
    await startEdge(b.url, e2.key);
    expect(await waitFor(() => owner(e1.edge.id))).toMatch(new RegExp(`^${a.gateway.instanceId}:`));
    expect(await waitFor(() => owner(e2.edge.id))).toMatch(new RegExp(`^${b.gateway.instanceId}:`));

    for (const [edge, seed] of [
      [e1.edge, "sim-a"],
      [e2.edge, "sim-b"],
    ] as const) {
      const { radio, nodes } = await addActiveRadio(edge.id, seed);
      const { command, delivered } = await svc.requestCommand(ctx, {
        radioId: radio.id,
        kind: "telemetry",
        targetPublicKey: nodes[0]!.publicKey,
        operations: [{ kind: "login", role: "guest" }, { kind: "status" }],
        priority: "interactive",
        timeoutMs: 10_000,
      });
      expect(delivered).toBe(true);
      const done = await waitFor(async () => {
        const row = await commandRow(command.id);
        return row.status === "succeeded" ? row : null;
      });
      const results = (done.result as { results: { ok: boolean; data: { batteryMv?: number } }[] }).results;
      expect(results).toHaveLength(2);
      expect(results[1]!.data.batteryMv).toBeGreaterThan(3000);
      expect(done.sentAt && done.ackedAt && done.completedAt).toBeTruthy();
    }
  });

  it("keeps a command queued while the edge is offline and replays it on reconnect", async () => {
    const { edge, key } = await svc.createEdge(ctx, "flaky edge");
    const first = await startEdge(replicas[0]!.url, key);
    await waitFor(() => owner(edge.id));
    const { radio } = await addActiveRadio(edge.id, "sim-replay");
    await first.conn.stop();
    await waitFor(async () => !(await owner(edge.id)));

    const { command, delivered } = await svc.requestCommand(ctx, {
      radioId: radio.id,
      kind: "discover",
      operations: [{ kind: "discover" }],
      timeoutMs: 30_000,
    });
    expect(delivered).toBe(false);
    expect((await commandRow(command.id)).status).toBe("queued");

    // Reconnect through the other replica, reusing the saved radio set.
    await first.mgr.stop();
    await startEdge(replicas[1]!.url, key, first.dir);
    await waitFor(async () => (await commandRow(command.id)).status === "succeeded");
  });

  it("replaces an older connection that uses the same key", async () => {
    const { edge, key } = await svc.createEdge(ctx, "duplicated edge");
    const older = await startEdge(replicas[0]!.url, key);
    const ownerA = await waitFor(() => owner(edge.id));
    await waitFor(async () => older.conn.state === "ready");
    const newer = await startEdge(replicas[1]!.url, key);
    await waitFor(async () => newer.conn.state === "ready");
    await waitFor(async () => (await owner(edge.id)) !== ownerA);
    expect(await owner(edge.id)).toMatch(new RegExp(`^${replicas[1]!.gateway.instanceId}:`));
    // The older edge backs off for minutes instead of fighting for the key.
    await waitFor(async () => older.conn.state === "connecting");
    await older.stop();
  });

  it("revocation from any replica kicks the edge within 1 second", async () => {
    const { edge, key } = await svc.createEdge(ctx, "to revoke");
    const running = await startEdge(replicas[0]!.url, key);
    await waitFor(async () => running.conn.state === "ready");
    const started = performance.now();
    await svc.revokeEdge(ctx, edge.id);
    await waitFor(async () => running.conn.state === "revoked", 1000);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(1000);
    await waitFor(async () => !(await owner(edge.id)));

    // The revoked key cannot connect again.
    const status = await new Promise<number>((resolve) => {
      const ws = new WebSocket(replicas[1]!.url, { headers: { authorization: `Bearer ${key}` } });
      ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      ws.on("error", () => undefined);
    });
    expect(status).toBe(401);
  });

  it("closes a socket that sends an invalid frame", async () => {
    const { key } = await svc.createEdge(ctx, "noisy edge");
    const code = await new Promise<number>((resolve) => {
      const ws = new WebSocket(replicas[0]!.url, { headers: { authorization: `Bearer ${key}` } });
      ws.on("open", () =>
        ws.send(JSON.stringify({ v: 1, type: "cmd.result", id: randomUUID(), ts: 1, payload: {} })),
      );
      ws.on("close", (c) => resolve(c));
    });
    expect(code).toBe(4400);
  });
});

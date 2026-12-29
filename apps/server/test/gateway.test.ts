// Milestone 1 exit criteria, against real Postgres and Redis and the real edge code:
// an edge connects through either of two server replicas, commands round-trip across replicas,
// and revocation disconnects the edge within a second.
// Milestone 2: adding a repeater enrolls the radio (the password is relayed once, never stored)
// and reads the repeater's settings into a snapshot, through the real MeshCore runtime and the
// simulated companion radio.
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import {
  auditEvents,
  commands,
  configChangeSets,
  configSnapshots,
  createDatabase,
  grants,
  telemetrySamples,
  discoveredNodes,
  edges,
  mqttBrokers,
  radioObserverBrokers,
  radios,
  repeaters,
  users,
  verifyAuditChain,
  type Database,
} from "@atalaya/db";
import { STEP_RETRY } from "@atalaya/driver-core";
import type * as DriverCore from "@atalaya/driver-core";
import { SIM_ADMIN_PASSWORD, setSimulatedNetwork } from "@atalaya/driver-meshcore/edge";
import { runMigrations } from "@atalaya/db/migrate";
import { startTestDatabase } from "@atalaya/db/testing";
import {
  CloseCode,
  EDGE_WS_PATH,
  encode,
  MIN_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  type Payload,
  type RadioInfo,
} from "@atalaya/protocol";
import { Aedes } from "aedes";
import { and, eq, gt } from "drizzle-orm";
import { Redis } from "ioredis";
import pino from "pino";
import { GenericContainer, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";

// Steps are still tried again after no reply, with a short pause instead of 5 s.
vi.mock("@atalaya/driver-core", async (actual) => ({
  ...(await actual<typeof DriverCore>()),
  STEP_RETRY: { times: 3, delayMs: 200 },
}));
import { startDockerEdge } from "./docker-edge";
import { keys } from "@/server/gateway/bus";
import { pendingNotifications } from "@/server/notifications/queue";
import { createGateway, MESSAGE_BURST, type Gateway } from "@/server/gateway/gateway";
import { sealKeyFrom } from "@/server/secrets";
import * as svc from "@/server/services/edges";
import * as brokers from "@/server/services/brokers";
import * as auditSvc from "@/server/services/audit";
import * as cli from "@/server/services/cli";
import * as cfg from "@/server/services/config";
import { collectTelemetry, telemetryInFlight } from "@/server/services/telemetry";
import * as device from "@/server/services/radio-device";
import * as reps from "@/server/services/repeaters";
import * as routes from "@/server/services/routes";

const sealKey = sealKeyFrom("integration-test-secret-integration-test-secret");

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
  const gateway = createGateway({ db, redis, subscriber: sub, logger: log, sealKey });
  const server = createServer((_req, res) => res.writeHead(404).end());
  server.on("upgrade", (req, socket, head) => void gateway.handleUpgrade(req, socket, head));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}${EDGE_WS_PATH}`;
  const replica = { gateway, server, url, sub };
  replicas.push(replica);
  return replica;
}

async function startEdge(url: string, apiKey: string) {
  const edge = startDockerEdge(url, apiKey);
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
async function addActiveRadio(edgeId: string, seed: string, count = 2) {
  const radio = await svc.createRadio(ctx, edgeId, {
    name: seed,
    technology: "meshcore",
    transport: { kind: "simulated", seed, repeaters: count },
  });
  // Connected is not enough: the server takes tests for an edge once it has said hello.
  await waitFor(
    async () => (await db.select().from(edges).where(eq(edges.id, edgeId)))[0]?.status === "online",
  );
  expect((await svc.testRadio(ctx, radio.id)).delivered).toBe(true);
  await waitFor(async () => (await radioRow(radio.id)).status === "tested");
  await svc.confirmRadio(ctx, radio.id);
  await waitFor(async () => (await radioRow(radio.id)).linkStatus === "connected");
  const nodes = await waitFor(async () => {
    const rows = await db.select().from(discoveredNodes).where(eq(discoveredNodes.radioId, radio.id));
    return rows.length === count ? rows.sort((a, b) => a.name.localeCompare(b.name)) : null;
  });
  return { radio, nodes };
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
    // Every step a node may get twice is stored with its retry after no reply.
    expect(command.operations).toEqual([{ kind: "discover", retry: STEP_RETRY }]);

    // Restart and reconnect through the other replica: the server sends the radio set again.
    await first.mgr.stop();
    await startEdge(replicas[1]!.url, key);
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

  it("applies an edge's messages in the order it sent them", async () => {
    const { edge, key } = await svc.createEdge(ctx, "ordered edge");
    const radio = await svc.createRadio(ctx, edge.id, {
      name: "ordered radio",
      technology: "meshcore",
      transport: { kind: "simulated", seed: `ordered-${process.pid}`, repeaters: 1 },
    });
    const ws = new WebSocket(replicas[0]!.url, { headers: { authorization: `Bearer ${key}` } });
    const welcomed = new Promise<void>((resolve) =>
      ws.on("message", (d) => {
        if (JSON.parse(String(d)).type === "welcome") resolve();
      }),
    );
    await new Promise<void>((resolve) => ws.on("open", () => resolve()));
    ws.send(
      encode("hello", {
        protocolVersion: PROTOCOL_VERSION,
        agentVersion: "test",
        technologies: ["meshcore"],
        serialPorts: [],
        radioSetVersion: 0,
      }),
    );
    await welcomed;
    // The ack's handler has more to do than the status's: unordered, the ack landed last.
    for (let i = 0; i < 5; i++) {
      ws.send(encode("radio.sync.ack", { version: 0, radios: [{ radioId: radio.id, state: "connecting" }] }));
      ws.send(encode("radio.status", { radioId: radio.id, state: "connected" }));
      await waitFor(async () => (await radioRow(radio.id)).linkStatus === "connected");
      await new Promise((r) => setTimeout(r, 300));
      expect((await radioRow(radio.id)).linkStatus).toBe("connected");
    }
    ws.close();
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

  it("refuses an edge too old or newer than itself, and keeps its version for its page", async () => {
    const { edge, key } = await svc.createEdge(ctx, "mismatched edge");
    for (const protocolVersion of [MIN_PROTOCOL_VERSION - 1, PROTOCOL_VERSION + 1]) {
      const code = await new Promise<number>((resolve) => {
        const ws = new WebSocket(replicas[0]!.url, { headers: { authorization: `Bearer ${key}` } });
        ws.on("open", () =>
          ws.send(
            encode("hello", {
              protocolVersion,
              agentVersion: `test-${protocolVersion}`,
              technologies: ["meshcore"],
              serialPorts: [],
              radioSetVersion: 0,
            }),
          ),
        );
        ws.on("close", (c) => resolve(c));
      });
      expect(code).toBe(CloseCode.UnsupportedVersion);
      const row = await waitFor(async () => {
        const [e] = await db.select().from(edges).where(eq(edges.id, edge.id));
        return e?.protocolVersion === protocolVersion && e;
      });
      expect(row.agentVersion).toBe(`test-${protocolVersion}`);
      expect(row.status).not.toBe("online");
    }
  });

  it("keeps the revision an edge names, and forgets it when an edge without one takes over", async () => {
    const { edge, key } = await svc.createEdge(ctx, "revised edge");
    const revision = async () => {
      const [e] = await db.select().from(edges).where(eq(edges.id, edge.id));
      return e!.edgeRevision;
    };
    const hello: Payload<"hello"> = {
      protocolVersion: PROTOCOL_VERSION,
      agentVersion: "test",
      technologies: ["meshcore"],
      serialPorts: [],
      radioSetVersion: 0,
    };
    for (const edgeRevision of [7, undefined]) {
      const ws = new WebSocket(replicas[0]!.url, { headers: { authorization: `Bearer ${key}` } });
      const welcomed = new Promise<void>((resolve) =>
        ws.on("message", (d) => {
          if (JSON.parse(String(d)).type === "welcome") resolve();
        }),
      );
      ws.on("open", () => ws.send(encode("hello", { ...hello, ...(edgeRevision ? { edgeRevision } : {}) })));
      await welcomed;
      expect(await revision()).toBe(edgeRevision ?? null);
      ws.close();
    }
  });

  it("closes a socket that floods messages, or says hello twice", async () => {
    const { key } = await svc.createEdge(ctx, "flooding edge");
    const flood = await new Promise<number>((resolve) => {
      const ws = new WebSocket(replicas[0]!.url, { headers: { authorization: `Bearer ${key}` } });
      ws.on("open", () => {
        for (let i = 0; i < MESSAGE_BURST + 50; i++)
          ws.send(JSON.stringify({ v: 1, type: "ping", id: randomUUID(), ts: 1, payload: {} }));
      });
      ws.on("close", (c) => resolve(c));
    });
    expect(flood).toBe(4429);

    const hello: Payload<"hello"> = {
      protocolVersion: PROTOCOL_VERSION,
      agentVersion: "test",
      technologies: ["meshcore"],
      serialPorts: [],
      radioSetVersion: 0,
    };
    const twice = await new Promise<number>((resolve) => {
      const ws = new WebSocket(replicas[0]!.url, { headers: { authorization: `Bearer ${key}` } });
      ws.on("open", () => ws.send(encode("hello", hello)));
      ws.on("message", (raw) => {
        if (JSON.parse(raw.toString()).type === "welcome") ws.send(encode("hello", hello));
      });
      ws.on("close", (c) => resolve(c));
    });
    expect(twice).toBe(4400);
  });
});

const repeaterRow = async (id: string) => (await db.select().from(repeaters).where(eq(repeaters.id, id)))[0]!;

/** Adds one of a radio's repeaters with the right password, and waits until its settings are read. */
async function enrolled(radioId: string, publicKey: string) {
  const { repeater, delivered } = await reps.addRepeater(ctx, {
    radioId,
    publicKey,
    password: SIM_ADMIN_PASSWORD,
  });
  expect(delivered).toBe(true);
  expect(repeater.status).toBe("pending");
  return waitFor(async () => {
    const r = await repeaterRow(repeater.id);
    return r.status === "ready" ? r : null;
  }, 45_000);
}

/**
 * The repeater most tests work on: Hilltop, behind an edge of its own. Enrolling and reading every
 * setting takes most of a test's time, so it happens once, for the first test that asks.
 */
let shared: Promise<{ radioId: string; repeaterId: string }> | undefined;
const hilltop = () =>
  (shared ??= (async () => {
    const { edge, key } = await svc.createEdge(ctx, "repeater edge");
    // Through replica B: the web request (this test) seals the password for whichever replica holds the edge.
    await startEdge(replicas[1]!.url, key);
    await waitFor(() => owner(edge.id));
    const { radio, nodes } = await addActiveRadio(edge.id, `sim-rep-${process.pid}`, 1);
    const ready = await enrolled(radio.id, nodes[0]!.publicKey);
    return { radioId: radio.id, repeaterId: ready.id };
  })());

// Tests with a radio of their own mostly wait for replies that never come, so they run side by side,
// next to those on the shared repeater, which take turns.
describe.concurrent("a radio of its own", () => {
  it("marks a wrong password untrusted, recovers by enrolling again, and refuses old firmware", async () => {
    const { edge, key } = await svc.createEdge(ctx, "second repeater edge");
    await startEdge(replicas[0]!.url, key);
    await waitFor(() => owner(edge.id));
    const { radio, nodes } = await addActiveRadio(edge.id, `sim-bad-${process.pid}`, 3);
    const [, ridge, tower] = nodes as [unknown, (typeof nodes)[0], (typeof nodes)[0]];

    const { repeater } = await reps.addRepeater(ctx, {
      radioId: radio.id,
      publicKey: tower.publicKey,
      password: "wrong",
    });
    const untrusted = await waitFor(async () => {
      const r = await repeaterRow(repeater.id);
      // Four tries: a wrong password gets no reply, like a lost one.
      return r.status === "untrusted" ? r : null;
    }, 60_000);
    expect(untrusted.statusDetail).toMatch(/Check the password/);
    await expect(reps.readConfig(ctx, repeater.id)).rejects.toThrow(/Enroll/);

    await reps.enrolAgain(ctx, repeater.id, SIM_ADMIN_PASSWORD);
    await waitFor(async () => (await repeaterRow(repeater.id)).status === "ready", 45_000);

    // "Ridge" is the third simulated repeater, which runs v1.8.2.
    const old = await reps.addRepeater(ctx, {
      radioId: radio.id,
      publicKey: ridge.publicKey,
      password: SIM_ADMIN_PASSWORD,
    });
    const refused = await waitFor(async () => {
      const r = await repeaterRow(old.repeater.id);
      return r.status === "unsupported" ? r : null;
    }, 30_000);
    expect(refused.statusDetail).toMatch(/v1\.8\.2 is too old/);
  }, 150_000);

  it("refuses to send a password to an offline edge", async () => {
    const { edge, key } = await svc.createEdge(ctx, "offline repeater edge");
    const running = await startEdge(replicas[0]!.url, key);
    await waitFor(() => owner(edge.id));
    const { radio, nodes } = await addActiveRadio(edge.id, `sim-off-${process.pid}`);
    await running.stop();
    await waitFor(async () => !(await owner(edge.id)));
    await expect(
      reps.addRepeater(ctx, {
        radioId: radio.id,
        publicKey: nodes[0]!.publicKey,
        password: SIM_ADMIN_PASSWORD,
      }),
    ).rejects.toThrow(/offline/);
    expect(await db.select().from(repeaters).where(eq(repeaters.radioId, radio.id))).toHaveLength(0);
  });

  it("records each path, switches to the best other one after failures, and floods when none is left", async () => {
    const { edge, key } = await svc.createEdge(ctx, "route edge");
    await startEdge(replicas[0]!.url, key);
    await waitFor(() => owner(edge.id));
    // Fixed: the seed picks the relay's one-byte path (a6), which must not be the e5 used below.
    const seed = "sim-route";
    const { radio, nodes } = await addActiveRadio(edge.id, seed, 2);
    const transport = { kind: "simulated" as const, seed, repeaters: 2 };
    // One relay away: its flooded reply teaches the radio a one-hop path.
    const tower = nodes.find((n) => n.name === "Water Tower")!;
    const { repeater } = await reps.addRepeater(ctx, {
      radioId: radio.id,
      publicKey: tower.publicKey,
      password: SIM_ADMIN_PASSWORD,
    });
    const ready = await waitFor(async () => {
      const r = await repeaterRow(repeater.id);
      return r.status === "ready" && r.route ? r : null;
    }, 45_000);
    // The first command flooded; the reply taught the radio its path, used ever since.
    const learned = ready.route!;
    expect(learned).toEqual({ kind: "direct", hashSize: 1, path: "a6" });
    const rows = async () => {
      const { rows: r } = await routes.routesOf(db, { id: repeater.id, radioId: radio.id });
      return new Map(r.map((x) => [x.routeKey, x]));
    };
    const learnedKey = routes.routeKey(learned);
    expect((await rows()).get("flood")).toMatchObject({ successes: 1, failures: 0, source: "flood" });
    expect((await rows()).get(learnedKey)!.successes).toBeGreaterThan(0);

    // Someone knows another way; then the relay moves, and the stored path stops arriving.
    await routes.addRoute(ctx, repeater.id, "c3 d4");
    setSimulatedNetwork(transport, tower.publicKey, { floodPath: "c3d4", working: ["c3d4"] });
    const check = () => routes.testRoute(ctx, repeater.id);
    await check();
    await waitFor(async () => (await repeaterRow(repeater.id)).routeFailStreak === 1, 20_000);
    expect((await repeaterRow(repeater.id)).routeNext).toBeNull();
    await check();
    const switched = await waitFor(async () => (await repeaterRow(repeater.id)).routeNext, 20_000);
    expect(switched).toEqual({ kind: "direct", path: "c3d4", hashSize: 1 });
    expect((await repeaterRow(repeater.id)).routeNextReason).toBe("failures");

    // The next command sets it on the radio, and gets through.
    await check();
    const after = await waitFor(async () => {
      const r = await repeaterRow(repeater.id);
      return r.routeNext === null && routes.routeKey(r.route!) === "1:c3d4" ? r : null;
    }, 20_000);
    expect(after.routeFailStreak).toBe(0);
    expect((await rows()).get("1:c3d4")).toMatchObject({ successes: 1, failures: 0, source: "added" });
    expect((await rows()).get(learnedKey)!.failures).toBe(2);

    // Forget the old path; then this one fails too, and with no path left the radio floods.
    await routes.forgetRoute(ctx, repeater.id, (await rows()).get(learnedKey)!.id);
    setSimulatedNetwork(transport, tower.publicKey, { floodPath: "e5", working: ["e5"] });
    await check();
    await waitFor(async () => (await repeaterRow(repeater.id)).routeFailStreak === 1, 20_000);
    await check();
    expect(await waitFor(async () => (await repeaterRow(repeater.id)).routeNext, 20_000)).toEqual({
      kind: "flood",
    });
    await check();
    const flooded = await waitFor(async () => {
      const r = await repeaterRow(repeater.id);
      return r.routeNext === null && routes.routeKey(r.route!) === "1:e5" ? r : null;
    }, 20_000);
    expect(flooded.routeTried).toEqual([]);
    const final = await rows();
    expect(final.get("flood")!.successes).toBe(2);
    expect(final.get("1:e5")).toMatchObject({ source: "learned" });
    expect(final.has(learnedKey)).toBe(false);
  }, 180_000);

  it("manages a radio attached to a computer as itself, when its firmware takes commands", async () => {
    const { edge, key } = await svc.createEdge(ctx, "own radio edge");
    await startEdge(replicas[0]!.url, key);
    await waitFor(() => owner(edge.id));
    const name = `sim-own-${process.pid}`;
    const { radio } = await addActiveRadio(edge.id, name, 1);
    const row = () => radioRow(radio.id);
    const info = async () => (await row()).selfInfo as RadioInfo | null;
    // It is asked for its settings and status as soon as it connects.
    const known = await waitFor(async () => device.deviceConfigOf(await row()));
    expect(known.config).toMatchObject({
      firmware: "1.19.0",
      board: "Simulated companion",
      complete: true,
      values: { name: `Sim ${name}`, "radio.freq": 910.525, "radio.sf": 7, tx: 22, cad: false },
      fields: { gps: { status: "unsupported" }, "wifi.ssid": { status: "unsupported" } },
    });
    expect((await waitFor(async () => device.deviceStatusOf(await row()))).values).toMatchObject({
      batteryMv: 4100,
      packetsRecv: 1832,
    });

    // The size kept for the radio no longer counts once it is set on the radio itself.
    await svc.setRadioSettings(ctx, radio.id, { pathHashSize: 2 });
    await waitFor(async () => (await info())?.pathHashSize === 2 && (await row()).linkStatus === "connected");
    const change = async (values: Record<string, unknown>) => {
      const base = device.deviceConfigOf(await row())!;
      return device.applyDeviceConfig(ctx, radio.id, {
        baseId: base.id,
        base: base.config.values,
        values,
        confirm: name,
      });
    };
    await waitFor(async () => {
      const c = await commandRow((await device.readDevice(ctx, radio.id)).id);
      return waitFor(async () => (await commandRow(c.id)).settledAt);
    });
    expect(await change({ name: "Barn", "radio.sf": "8", "path.hash.mode": "2" })).toMatchObject({
      ok: true,
    });
    const done = await waitFor(async () => {
      const c = device.deviceChangeOf(await row());
      return c && c.status !== "applying" && c;
    });
    expect(done.changes.map((c) => [c.key, c.outcome]).sort()).toEqual([
      ["name", "applied"],
      ["path.hash.mode", "applied"],
      ["radio.sf", "applied"],
    ]);
    expect((await row()).settings).toEqual({});
    // The edge says what the radio is like now, without connecting to it again, and forgets the size.
    await waitFor(async () => {
      const [e] = await db.select().from(edges).where(eq(edges.id, edge.id));
      return e!.radioSetAppliedVersion === e!.radioSetVersion;
    });
    const now = await waitFor(async () => {
      const i = await info();
      return i?.name === "Barn" ? i : null;
    });
    expect(now).toMatchObject({ radio: { sf: 8 }, pathHashSize: 3, cli: true });
    expect((await row()).name).toBe(name);

    const line = async (l: string) => {
      const r = await device.runDeviceCli(ctx, radio.id, l);
      if (r.status !== "sent") return r.status;
      await waitFor(async () => (await commandRow(r.commandId)).settledAt);
      return (await device.deviceCliLog(ctx, radio.id)).at(-1)!.reply;
    };
    expect(await line("get radio")).toBe("> 910.525,62.5,8,5");
    expect(await line("poweroff")).toBe("confirm");

    // A restart closes the link; the edge connects again by itself.
    const before = (await row()).lastConnectedAt!;
    const restart = await device.restartDevice(ctx, radio.id);
    await waitFor(async () => (await commandRow(restart.id)).status === "succeeded");
    await waitFor(async () => {
      const r = await row();
      return r.linkStatus === "connected" && r.lastConnectedAt! > before;
    }, 20_000);
    expect((await info())?.pathHashSize).toBe(3);

    // One whose firmware does not, as the edge last saw it, is left as it was.
    const { cli: _, ...older } = (await info())!;
    await db.update(radios).set({ selfInfo: older }).where(eq(radios.id, radio.id));
    await expect(device.readDevice(ctx, radio.id)).rejects.toThrow(/firmware, or its edge, is too old/);
    await db
      .update(radios)
      .set({ selfInfo: { ...older, cli: true }, linkStatus: "disconnected" })
      .where(eq(radios.id, radio.id));
    await expect(device.readDevice(ctx, radio.id)).rejects.toThrow(/not connected to its edge/);
  }, 90_000);

  it("keeps the contact settings the edge set, sets the path hash size, and records paths at that size", async () => {
    const { edge, key } = await svc.createEdge(ctx, "hash edge");
    await startEdge(replicas[0]!.url, key);
    await waitFor(() => owner(edge.id));
    const { radio, nodes } = await addActiveRadio(edge.id, `sim-hash-${process.pid}`, 2);
    // The test probe left the radio alone; connecting set the contact policy and reported it.
    const info = await waitFor(async () => {
      const i = (await radioRow(radio.id)).selfInfo as RadioInfo | null;
      return i?.contacts ? i : null;
    });
    expect(info.contacts).toEqual({
      max: 350,
      autoAdd: ["repeater"],
      overwriteOldest: true,
      policy: "applied",
    });
    expect(info.publicKey).toBe((await radioRow(radio.id)).selfPublicKey);
    const hashSize = async () => ((await radioRow(radio.id)).selfInfo as RadioInfo | null)?.pathHashSize;
    expect(await waitFor(hashSize)).toBe(1);

    // Saving it makes the edge reconnect and set it.
    await svc.setRadioSettings(ctx, radio.id, { pathHashSize: 2 });
    expect((await radioRow(radio.id)).settings).toEqual({ pathHashSize: 2 });
    await waitFor(
      async () => (await hashSize()) === 2 && (await radioRow(radio.id)).linkStatus === "connected",
      30_000,
    );

    // A flood from the radio now teaches it a path of 2-byte hashes.
    const tower = nodes.find((n) => n.name === "Water Tower")!;
    const { repeater } = await reps.addRepeater(ctx, {
      radioId: radio.id,
      publicKey: tower.publicKey,
      password: SIM_ADMIN_PASSWORD,
    });
    const ready = await waitFor(async () => {
      const r = await repeaterRow(repeater.id);
      return r.status === "ready" && r.route ? r : null;
    }, 45_000);
    expect(ready.route).toMatchObject({ kind: "direct", hashSize: 2, path: /^[0-9a-f]{4}$/ });
    const { rows } = await routes.routesOf(db, { id: repeater.id, radioId: radio.id });
    expect(rows.map((r) => r.routeKey)).toContain(routes.routeKey(ready.route!));
  }, 120_000);
});

/** Not side by side with the others in their group. */
const inTurn = { concurrent: false, timeout: 180_000 };

describe.concurrent("a shared repeater", () => {
  it(
    "enrolls the radio with the password once, then reads every setting into a snapshot",
    inTurn,
    async () => {
      const { radioId, repeaterId } = await hilltop();
      const ready = await repeaterRow(repeaterId);
      expect(ready.name).toBe("Hilltop");
      // Hilltop is a Heltec V4.3: the first read names the board, and a second reads its own settings.
      expect(ready).toMatchObject({
        firmwareVersion: "1.19.0",
        board: "Heltec V4.3 OLED",
        statusDetail: null,
      });
      const reads = await db
        .select()
        .from(commands)
        .where(eq(commands.repeaterId, repeaterId))
        .orderBy(commands.queuedAt);
      const followUp = reads.filter((c) => c.kind === "config.read").at(-1)!;
      expect((followUp.operations as { command?: string }[]).map((o) => o.command ?? "login")).toEqual([
        "login",
        "ver",
        "get radio.fem.rxgain",
      ]);
      expect(ready.trustStatus).toMatchObject({ trusted: true, radioId });

      const [snap] = await db
        .select()
        .from(configSnapshots)
        .where(eq(configSnapshots.id, ready.currentSnapshotId!));
      const config = snap!.config as unknown as reps.SnapshotConfig;
      expect(config.complete).toBe(true);
      expect(config.values).toMatchObject({
        name: "Hilltop",
        "radio.freq": 910.525,
        "radio.sf": 7,
        tx: 22,
        repeat: true,
        "radio.rxgain": true,
        "radio.fem.rxgain": false,
      });
      expect(config.board).toBe("Heltec V4.3 OLED");
      expect(config.values["guest.password"]).toBeUndefined();

      // The password is in no stored command, result or snapshot.
      const stored = JSON.stringify(
        await db.select().from(commands).where(eq(commands.repeaterId, repeaterId)),
      );
      expect(stored).not.toContain(`"${SIM_ADMIN_PASSWORD}"`);
      expect(stored).toContain('"kind":"enrol"');
      expect(JSON.stringify(snap)).not.toContain(SIM_ADMIN_PASSWORD);

      // A second add of the same repeater is refused.
      await expect(
        reps.addRepeater(ctx, { radioId, publicKey: ready.publicKey, password: "x" }),
      ).rejects.toThrow(/already added/);

      // Re-reading only the missing fields refuses when nothing is missing; a full re-read works.
      await expect(reps.readConfig(ctx, repeaterId, { onlyMissing: true })).rejects.toThrow(/Every setting/);
      await reps.readConfig(ctx, repeaterId);
      expect((await repeaterRow(repeaterId)).status).toBe("reading");
      await waitFor(async () => (await repeaterRow(repeaterId)).status === "ready", 45_000);
      // Asked by hand less than a minute ago: refused until the cooldown ends.
      await expect(reps.readConfig(ctx, repeaterId)).rejects.toThrow(/Try again in \d+ seconds?/);

      // A telemetry reading on request is recorded like a scheduled one, then cools down the same.
      const samples = async () =>
        (await db.select().from(telemetrySamples).where(eq(telemetrySamples.repeaterId, repeaterId))).filter(
          (s) => s.outcome === "ok",
        ).length;
      const before = await samples();
      // Asked by someone the repeater is shared with: the owner's page and theirs both hear it is on
      // its way at once, and nobody can ask again until it is back.
      const sharedId = randomUUID();
      await db.insert(users).values({
        id: sharedId,
        name: "Sam",
        email: `sam-${sharedId}@example.com`,
        username: `sam-${sharedId.slice(0, 8)}`,
      });
      await db
        .insert(grants)
        .values({ userId: sharedId, resourceType: "repeater", resourceId: repeaterId, role: "editor" });
      const listener = redis.duplicate();
      const heard: string[] = [];
      listener.on("message", (channel: string, message: string) => heard.push(`${channel} ${message}`));
      await listener.subscribe(`user:${ctx.userId}:events`, `user:${sharedId}:events`);
      const told = (userId: string) =>
        heard.some((h) => h.startsWith(`user:${userId}:`) && h.includes(`"id":"${repeaterId}"`));
      const { command: reading } = await reps.requestTelemetry({ ...ctx, userId: sharedId }, repeaterId);
      expect(reading).toMatchObject({ kind: "telemetry", priority: "interactive", requestedBy: sharedId });
      expect(await telemetryInFlight(db, repeaterId)).toMatchObject({
        requestedBy: sharedId,
        requesterName: "Sam",
      });
      await waitFor(async () => told(ctx.userId) && told(sharedId), 5_000);
      await expect(reps.requestTelemetry(ctx, repeaterId)).rejects.toThrow(/already on its way/);
      await waitFor(async () => (await samples()) > before, 30_000);
      expect(await telemetryInFlight(db, repeaterId)).toBeNull();
      await expect(reps.requestTelemetry(ctx, repeaterId)).rejects.toThrow(/Try again in \d+ seconds?/);
      listener.disconnect();
    },
  );

  const changeSet = async (id: string) =>
    (await db.select().from(configChangeSets).where(eq(configChangeSets.id, id)))[0]!;
  const finished = (id: string) =>
    waitFor(async () => {
      const c = await changeSet(id);
      return c.status !== "applying" ? c : null;
    }, 30_000);
  const applyCommand = async (changeSetId: string) =>
    (await db.select().from(commands).where(eq(commands.changeSetId, changeSetId)))[0]!;
  const lines = (ops: unknown) =>
    (ops as { kind: string; command?: string }[]).map((o) => o.command ?? o.kind);

  it("sends only what changed, verifies it, and keeps who changed what", inTurn, async () => {
    const ready = await repeaterRow((await hilltop()).repeaterId);
    const repeater = { id: ready.id };
    const firstSnapshot = ready.currentSnapshotId!;
    const oldName = ready.name;
    const readBefore = (await cfg.snapshotHistory(db, repeater.id)).map((x) => x.source);

    // One field: one login, exactly one set and one verify get.
    const first = await cfg.applyConfig(ctx, repeater.id, {
      baseSnapshotId: firstSnapshot,
      values: { name: "Hilltop North", tx: "22" }, // tx unchanged: not sent
    });
    if (!first.ok) throw new Error(JSON.stringify(first));
    // While it runs, a second change, a read and a reboot wait.
    await expect(
      cfg.applyConfig(ctx, repeater.id, {
        baseSnapshotId: firstSnapshot,
        values: { tx: "20" },
        confirm: oldName,
      }),
    ).rejects.toThrow(/being applied/);
    await expect(reps.readConfig(ctx, repeater.id)).rejects.toThrow(/being applied/);
    await expect(reps.rebootRepeater(ctx, repeater.id)).rejects.toThrow(/being applied/);

    const done = await finished(first.changeSetId);
    expect(done.status).toBe("applied");
    expect(done.changes).toEqual([
      expect.objectContaining({ key: "name", from: oldName, to: "Hilltop North", outcome: "applied" }),
    ]);
    const cmd = await applyCommand(first.changeSetId);
    expect(cmd).toMatchObject({ kind: "config.apply", status: "succeeded", requestedBy: ctx.userId });
    expect(lines(cmd.operations)).toEqual(["login", "set name Hilltop North", "get name"]);
    const afterName = await repeaterRow(repeater.id);
    expect(afterName.name).toBe("Hilltop North");
    // It answered, and others who can see its settings hear about the change; its maker is not told.
    expect(afterName.lastReplyAt).not.toBeNull();
    // Queued just after the apply is recorded, so wait for it.
    const changed = await waitFor(async () =>
      (await pendingNotifications(redis)).find(
        (n) => n.dedupKey === `repeater.config_changed:${first.changeSetId}`,
      ),
    );
    const notices = await pendingNotifications(redis);
    expect(changed).toMatchObject({
      event: "repeater.config_changed",
      actorId: ctx.userId,
      details: { repeaterName: oldName, fields: [expect.any(String)], status: "applied" },
    });
    expect(notices.some((n) => n.dedupKey === `repeater.apply_failed:${first.changeSetId}`)).toBe(false);
    expect(afterName.currentSnapshotId).not.toBe(firstSnapshot);
    const [snap] = await db
      .select()
      .from(configSnapshots)
      .where(eq(configSnapshots.id, afterName.currentSnapshotId!));
    expect(snap).toMatchObject({ source: "apply", commandId: cmd.id });
    expect((snap!.config as unknown as reps.SnapshotConfig).values).toMatchObject({
      name: "Hilltop North",
      tx: 22,
      repeat: true,
    });

    // From the stale form: the same field is a conflict and sends nothing; another field applies.
    const stale = await cfg.applyConfig(ctx, repeater.id, {
      baseSnapshotId: firstSnapshot,
      values: { name: "Hilltop South" },
    });
    expect(stale).toMatchObject({
      ok: false,
      conflicts: [{ key: "name", base: oldName, current: "Hilltop North", yours: "Hilltop South" }],
    });
    expect((await changeSet((stale as { changeSetId: string }).changeSetId)).status).toBe("conflict");
    const other = await cfg.applyConfig(ctx, repeater.id, {
      baseSnapshotId: firstSnapshot,
      values: { name: oldName === "Hilltop North" ? "x" : oldName, tx: "20" },
      confirm: "Hilltop North",
    });
    if (!other.ok) throw new Error(JSON.stringify(other));
    expect((await finished(other.changeSetId)).status).toBe("applied");
    expect(lines((await applyCommand(other.changeSetId)).operations)).toEqual([
      "login",
      "set tx 20",
      "get tx",
    ]);

    // Radio parameters need the name typed, then go as one `set radio`.
    const base = (await repeaterRow(repeater.id)).currentSnapshotId!;
    expect(
      await cfg.applyConfig(ctx, repeater.id, { baseSnapshotId: base, values: { "radio.sf": "8" } }),
    ).toEqual({ ok: false, fieldErrors: { confirm: "Type Hilltop North to confirm." } });
    const radioChange = await cfg.applyConfig(ctx, repeater.id, {
      baseSnapshotId: base,
      values: { "radio.sf": "8", "radio.bw": "62.5" },
      confirm: "Hilltop North",
    });
    if (!radioChange.ok) throw new Error(JSON.stringify(radioChange));
    const radioDone = await finished(radioChange.changeSetId);
    expect(radioDone.changes).toEqual([
      expect.objectContaining({ key: "radio.sf", from: 7, to: 8, needsReboot: true, outcome: "applied" }),
    ]);
    expect(lines((await applyCommand(radioChange.changeSetId)).operations)).toEqual([
      "login",
      "set radio 910.525,62.5,8,5",
      "get radio",
    ]);

    // A write-only setting is sent sealed and never stored.
    const guest = await cfg.applyConfig(ctx, repeater.id, {
      baseSnapshotId: (await repeaterRow(repeater.id)).currentSnapshotId!,
      values: { "guest.password": "visitor-7731" },
    });
    if (!guest.ok) throw new Error(JSON.stringify(guest));
    expect((await finished(guest.changeSetId)).status).toBe("applied");
    const everything = JSON.stringify([
      await db.select().from(commands).where(eq(commands.repeaterId, repeater.id)),
      await db.select().from(configChangeSets).where(eq(configChangeSets.repeaterId, repeater.id)),
      await db.select().from(configSnapshots).where(eq(configSnapshots.repeaterId, repeater.id)),
    ]);
    expect(everything).not.toContain("visitor-7731");
    expect(everything).toContain("set guest.password ••••••");

    // Editors change safe settings only; viewers none.
    const editorId = randomUUID();
    const viewerId = randomUUID();
    await db.insert(users).values([
      { id: editorId, name: "Ed", email: "ed@example.com", username: "ed" },
      { id: viewerId, name: "Vi", email: "vi@example.com", username: "vi" },
    ]);
    await db.insert(grants).values([
      { userId: editorId, resourceType: "repeater", resourceId: repeater.id, role: "editor" },
      { userId: viewerId, resourceType: "repeater", resourceId: repeater.id, role: "viewer" },
    ]);
    const now = (await repeaterRow(repeater.id)).currentSnapshotId!;
    await expect(
      cfg.applyConfig({ ...ctx, userId: editorId }, repeater.id, {
        baseSnapshotId: now,
        values: { "radio.sf": "9" },
        confirm: "Hilltop North",
      }),
    ).rejects.toThrow(/Only an Admin or the owner can change Spreading factor/);
    await expect(
      cfg.applyConfig({ ...ctx, userId: viewerId }, repeater.id, {
        baseSnapshotId: now,
        values: { tx: "18" },
      }),
    ).rejects.toThrow(/does not allow/);
    const byEditor = await cfg.applyConfig({ ...ctx, userId: editorId }, repeater.id, {
      baseSnapshotId: now,
      values: { "advert.interval": "90" },
    });
    if (!byEditor.ok) throw new Error(JSON.stringify(byEditor));
    await finished(byEditor.changeSetId);
    expect((await applyCommand(byEditor.changeSetId)).requestedBy).toBe(editorId);

    // History: who changed what, newest first.
    const history = await cfg.changeHistory(db, repeater.id);
    expect(history.map((h) => [h.requesterName, h.status, h.changes.map((c) => c.key).join(",")])).toEqual([
      ["Ed", "applied", "advert.interval"],
      ["Operator", "applied", "guest.password"],
      ["Operator", "applied", "radio.sf"],
      ["Operator", "applied", "tx"],
      ["Operator", "conflict", "name"],
      ["Operator", "applied", "name"],
    ]);
    const snaps = await cfg.snapshotHistory(db, repeater.id);
    // Newest first. Enrolling read twice: every setting, then the ones only its board has.
    expect(readBefore.slice(-2)).toEqual(["read", "read"]);
    expect(snaps.map((x) => x.source)).toEqual(["apply", "apply", "apply", "apply", ...readBefore]);

    // Telemetry through the edge: status and sensors become one sample, kept out of the history.
    const asked = new Date();
    expect(await collectTelemetry(db, redis, repeater.id)).toBe("sent");
    expect(await collectTelemetry(db, redis, repeater.id)).toBe("busy");
    const sample = await waitFor(async () => {
      const [row] = await db
        .select()
        .from(telemetrySamples)
        .where(and(eq(telemetrySamples.repeaterId, repeater.id), gt(telemetrySamples.collectedAt, asked)));
      return row;
    }, 30_000);
    expect(sample.outcome).toBe("ok");
    expect(sample.batteryMv).toBeGreaterThan(3000);
    expect(sample.temperatureC).toEqual(expect.any(Number));
    expect(sample.uptimeS).toEqual(expect.any(Number));
    const tele = (await db.select().from(commands).where(eq(commands.repeaterId, repeater.id))).find(
      (c) => c.kind === "telemetry" && c.queuedAt >= asked,
    );
    expect(tele).toMatchObject({ origin: "scheduler", requestedBy: null, priority: "telemetry" });
    const detail = await reps.repeaterDetail(db, ctx.userId, repeater.id);
    expect(detail!.history.some((h) => h.kind === "telemetry")).toBe(false);
  });

  it("changes region scopes as region commands, saved on the repeater and verified", inTurn, async () => {
    const ready = await repeaterRow((await hilltop()).repeaterId);
    const repeater = { id: ready.id };
    const values = async (snapshotId: string) =>
      (
        (await db.select().from(configSnapshots).where(eq(configSnapshots.id, snapshotId)))[0]!
          .config as unknown as reps.SnapshotConfig
      ).values;
    // The simulator starts with west and bay under it.
    expect(await values(ready.currentSnapshotId!)).toMatchObject({
      regions: "*^ F\n west F\n  bay F",
      "region.default": "",
    });

    // As the editor sends it: in its own order, with the default naming a new region.
    const sent = await cfg.applyConfig(ctx, repeater.id, {
      baseSnapshotId: ready.currentSnapshotId!,
      values: { regions: "* F\n west F\n east^ F\n  harbour", "region.default": "east" },
    });
    if (!sent.ok) throw new Error(JSON.stringify(sent));
    const done = await finished(sent.changeSetId);
    const cmd = await applyCommand(sent.changeSetId);
    expect(done.status).toBe("applied");
    expect(lines(cmd.operations)).toEqual([
      "login",
      // bay goes with nothing under it: removed first, to make room.
      "region remove bay",
      "region put east",
      "region put harbour east",
      "region denyf harbour",
      "region home east",
      "region save",
      "region default east",
      "region",
      "region default",
    ]);
    const after = await repeaterRow(repeater.id);
    expect(await values(after.currentSnapshotId!)).toMatchObject({
      regions: "* F\n east^ F\n  harbour\n west F",
      "region.default": "east",
    });

    // The repeater turns floods on for its default scope, so one that denies them is refused, as is
    // a default naming no region in the list: before anything is sent.
    await expect(
      cfg.applyConfig(ctx, repeater.id, {
        baseSnapshotId: after.currentSnapshotId!,
        values: { "region.default": "harbour" },
      }),
    ).rejects.toThrow(/must allow floods/);
    await expect(
      cfg.applyConfig(ctx, repeater.id, {
        baseSnapshotId: after.currentSnapshotId!,
        values: { "region.default": "nowhere" },
      }),
    ).rejects.toThrow(/Add "nowhere" to the region scopes/);
    await expect(
      cfg.applyConfig(ctx, repeater.id, {
        baseSnapshotId: after.currentSnapshotId!,
        values: { regions: "* F\n a.b" },
      }),
    ).resolves.toMatchObject({
      ok: false,
      fieldErrors: { regions: expect.stringMatching(/letters, digits/) },
    });
  });

  // Milestone 6: every CLI line is audited with passwords redacted; editors are refused server-side.
  it(
    "runs lines for owners and admins only, confirms dangerous ones, and never keeps a password",
    inTurn,
    async () => {
      const ready = await repeaterRow((await hilltop()).repeaterId);
      const repeater = { id: ready.id };

      const adminId = randomUUID();
      const editorId = randomUUID();
      await db.insert(users).values([
        { id: adminId, name: "Ada", email: "ada@example.com", username: "ada" },
        { id: editorId, name: "Eddie", email: "eddie@example.com", username: "eddie" },
      ]);
      await db.insert(grants).values([
        { userId: adminId, resourceType: "repeater", resourceId: repeater.id, role: "admin" },
        { userId: editorId, resourceType: "repeater", resourceId: repeater.id, role: "editor" },
      ]);
      const asAdmin: svc.Ctx = { db, redis, userId: adminId, sealKey };
      const asEditor: svc.Ctx = { db, redis, userId: editorId, sealKey };
      const cliCommands = async () =>
        (await db.select().from(commands).where(eq(commands.repeaterId, repeater.id))).filter(
          (c) => c.kind === "cli",
        );
      const settle = (commandId: string) =>
        waitFor(async () => {
          const c = await commandRow(commandId);
          return ["queued", "sent", "acked"].includes(c.status) ? null : c;
        }, 30_000);

      // Editors are refused before anything is sent, and the console is not theirs to read.
      const before = (await cliCommands()).length;
      await expect(cli.runCli(asEditor, repeater.id, "get tx")).rejects.toThrow(/role does not allow/);
      await expect(cli.cliLog(asEditor, repeater.id)).rejects.toThrow(/role does not allow/);
      expect((await cliCommands()).length).toBe(before);
      await expect(cli.runCli(asAdmin, repeater.id, "get tx\nreboot")).rejects.toThrow(/single line/);

      // A read: sent as login + the line, the reply comes back, both ends audited.
      const [now] = await db
        .select()
        .from(configSnapshots)
        .where(eq(configSnapshots.id, ready.currentSnapshotId!));
      const { tx } = (now!.config as unknown as reps.SnapshotConfig).values;
      const read = await cli.runCli(asAdmin, repeater.id, "get tx");
      if (read.status !== "sent") throw new Error("not sent");
      expect(read.classification).toBe("read");
      const readCmd = await settle(read.commandId);
      expect(readCmd).toMatchObject({ status: "succeeded", requestedBy: adminId, priority: "interactive" });
      expect(await cli.cliEntry(asAdmin, repeater.id, read.commandId)).toMatchObject({
        command: "get tx",
        reply: `> ${tx}`,
        by: "Ada",
      });

      // What hands over or erases the repeater is the owner's alone, confirmed or not.
      const sent = (await cliCommands()).length;
      for (const line of ["password hunter2", " PASSWORD x", `setperm ${"ab".repeat(32)} 3`, "erase"])
        await expect(cli.runCli(asAdmin, repeater.id, line, { confirm: ready.name })).rejects.toThrow(
          /Only the owner can send this/,
        );
      // The firmware skips a tag, so a line behind one is refused for everyone, two bytes in one letter too.
      for (const who of [asAdmin, ctx])
        for (const line of ["ab|password hunter2", "é|erase", `zz|password ${"x".repeat(140)}`])
          await expect(cli.runCli(who, repeater.id, line, { confirm: ready.name })).rejects.toThrow(
            /Leave out the tag/,
          );
      // Admins may still update the firmware over the air.
      expect(await cli.runCli(asAdmin, repeater.id, "start ota")).toMatchObject({ status: "confirm" });
      expect((await cliCommands()).length).toBe(sent);

      // Dangerous: nothing is sent until the repeater's name is typed.
      const ask = await cli.runCli(ctx, repeater.id, "password hunter2");
      expect(ask).toEqual({
        status: "confirm",
        classification: "dangerous",
        command: "password ••••••",
        repeaterName: ready.name,
      });
      await expect(
        cli.runCli(ctx, repeater.id, "password hunter2", { confirm: "nope" }),
      ).resolves.toMatchObject({
        status: "confirm",
      });
      const pw = await cli.runCli(ctx, repeater.id, "password hunter2", { confirm: ready.name });
      if (pw.status !== "sent") throw new Error("not sent");
      const pwCmd = await settle(pw.commandId);
      expect(pwCmd.status).toBe("succeeded");
      // The simulator echoes the new password, as the firmware does; only the redacted form is kept.
      expect(await cli.cliEntry(asAdmin, repeater.id, pw.commandId)).toMatchObject({
        command: "password ••••••",
        reply: "••••••",
      });
      const guest = await cli.runCli(asAdmin, repeater.id, "get guest.password");
      if (guest.status !== "sent") throw new Error("not sent");
      await settle(guest.commandId);
      expect((await cli.cliEntry(asAdmin, repeater.id, guest.commandId))!.reply).toBe("••••••");

      // A set of a modeled setting is read back, so the saved settings stay true.
      const set = await cli.runCli(asAdmin, repeater.id, "set name Hilltop CLI");
      if (set.status !== "sent") throw new Error("not sent");
      await settle(set.commandId);
      const reread = await waitFor(async () => {
        const r = await repeaterRow(repeater.id);
        if (r.status !== "ready" || r.currentSnapshotId === ready.currentSnapshotId) return null;
        const [snap] = await db
          .select()
          .from(configSnapshots)
          .where(eq(configSnapshots.id, r.currentSnapshotId!));
        return (snap!.config as unknown as reps.SnapshotConfig).values.name === "Hilltop CLI" ? snap : null;
      }, 30_000);
      expect(reread.source).toBe("read");
      const rereadCmd = await commandRow(reread.commandId!);
      expect((rereadCmd.operations as { command?: string }[]).map((o) => o.command).filter(Boolean)).toEqual([
        "ver",
        "get name",
      ]);

      // Every line is in the audit log, sent and finished, and the password is nowhere.
      const events = await db
        .select()
        .from(auditEvents)
        .where(eq(auditEvents.resourceId, repeater.id))
        .orderBy(auditEvents.id);
      const cliEvents = events.filter((e) => e.action.startsWith("cli."));
      const byWhom = cliEvents.filter((e) => e.action === "cli.command");
      expect(byWhom.map((e) => [e.details.command, e.actorUserId])).toEqual([
        ["get tx", adminId],
        ["password ••••••", ctx.userId],
        ["get guest.password", adminId],
        ["set name Hilltop CLI", adminId],
      ]);
      expect(cliEvents.filter((e) => e.action === "cli.finished")).toHaveLength(4);
      const everything = JSON.stringify([
        await db.select().from(commands),
        await db.select().from(auditEvents),
      ]);
      expect(everything).not.toContain("hunter2");
      expect(everything).not.toMatch(/password now/);
      expect((await verifyAuditChain(db)).ok).toBe(true);

      // Activity: the admin sees the CLI; the editor sees only their own actions and settings history.
      const full = await auditSvc.repeaterActivity(db, {
        repeaterId: repeater.id,
        userId: adminId,
        full: true,
        kind: "cli",
      });
      expect(full.events).toHaveLength(8);
      const limited = await auditSvc.repeaterActivity(db, {
        repeaterId: repeater.id,
        userId: editorId,
        full: false,
      });
      expect(limited.events.some((e) => e.action.startsWith("cli."))).toBe(false);
      // Nothing on record is an empty list, with nobody to name.
      const none = await auditSvc.repeaterActivity(db, {
        repeaterId: randomUUID(),
        userId: adminId,
        full: true,
      });
      expect(none).toMatchObject({ events: [], names: new Map(), more: false });

      // A burst of lines is cut off.
      await redis.set(`atalaya:rate:cli:${adminId}`, String(cli.CLI_RATE_LIMIT), "EX", 60);
      await expect(cli.runCli(asAdmin, repeater.id, "ver")).rejects.toThrow(/Too many/);
    },
  );
});

describe("MQTT observers", () => {
  it("publishes through the owner's brokers, keeps passwords sealed and follows broker changes", async () => {
    // A broker that takes one login and records what observers publish.
    const aedes = await Aedes.createBroker();
    aedes.authenticate = (_c, u, p, done) =>
      u === "observer" && p?.toString() === "broker-pass-1"
        ? done(null, true)
        : done(Object.assign(new Error("bad login"), { returnCode: 4 }), false);
    const published: { topic: string; body: Record<string, unknown> }[] = [];
    aedes.on("publish", (packet, client) => {
      if (client) published.push({ topic: packet.topic, body: JSON.parse(packet.payload.toString()) });
    });
    const mqttServer = createNetServer(aedes.handle);
    await new Promise<void>((r) => mqttServer.listen(0, "127.0.0.1", r));
    const brokerUrl = `mqtt://127.0.0.1:${(mqttServer.address() as AddressInfo).port}`;
    try {
      const { edge, key } = await svc.createEdge(ctx, "observer edge");
      await startEdge(replicas[1]!.url, key);
      await waitFor(() => owner(edge.id));
      const { radio } = await addActiveRadio(edge.id, `sim-observer-${process.pid}`, 2);
      const KEY = (await radioRow(radio.id)).selfPublicKey!.toUpperCase();

      await expect(
        brokers.createBroker(ctx, { name: "Bad", url: "https://x.example.org", auth: "none" }),
      ).rejects.toThrow(/must start with/);
      const broker = await brokers.createBroker(ctx, {
        name: "Local",
        url: brokerUrl,
        auth: "password",
        username: "observer",
        password: "broker-pass-1",
      });
      // Kept sealed, never in the clear, and the UI sees only that one is set.
      const [stored] = await db.select().from(mqttBrokers).where(eq(mqttBrokers.id, broker.id));
      expect(stored!.passwordSealed).toBeTruthy();
      expect(JSON.stringify(stored)).not.toContain("broker-pass-1");
      expect((await brokers.listBrokers(ctx))[0]).toMatchObject({ name: "Local", hasPassword: true });
      expect(JSON.stringify(await brokers.listBrokers(ctx))).not.toContain("broker-pass-1");

      // Another user can neither see the broker nor use it.
      const otherId = randomUUID();
      await db
        .insert(users)
        .values({ id: otherId, name: "Other", email: "other-mqtt@example.com", username: "othermqtt" });
      const other = { ...ctx, userId: otherId };
      expect(await brokers.listBrokers(other)).toEqual([]);
      await expect(
        brokers.updateBroker(other, broker.id, { name: "x", url: brokerUrl, auth: "none" }),
      ).rejects.toThrow(/not found/i);
      await expect(
        brokers.setRadioObserver(ctx, radio.id, { region: "AUST", brokerIds: [broker.id] }),
      ).rejects.toThrow(/airport code/);

      await brokers.setRadioObserver(ctx, radio.id, { region: "test", brokerIds: [broker.id] });
      const statusTopic = `meshcore/TEST/${KEY}/status`;
      await waitFor(async () => published.some((p) => p.topic === statusTopic && p.body.status === "online"));
      await waitFor(async () => (await radioRow(radio.id)).observerStatus[0]?.state === "connected");
      expect((await radioRow(radio.id)).linkStatus).toBe("connected");

      // A changed password reaches the edge, which reconnects with it; a blank one keeps it.
      await brokers.updateBroker(ctx, broker.id, {
        name: "Local",
        url: brokerUrl,
        auth: "password",
        username: "observer",
        password: "wrong",
      });
      await waitFor(async () => (await radioRow(radio.id)).observerStatus[0]?.state === "error", 15_000);
      expect((await radioRow(radio.id)).observerStatus[0]?.error).toMatch(/refused the login/);
      await brokers.updateBroker(ctx, broker.id, {
        name: "Local",
        url: brokerUrl,
        auth: "password",
        username: "observer",
        password: "broker-pass-1",
      });
      await brokers.updateBroker(ctx, broker.id, {
        name: "Local mesh",
        url: brokerUrl,
        auth: "password",
        username: "observer",
        password: "",
      });
      await waitFor(async () => (await radioRow(radio.id)).observerStatus[0]?.state === "connected", 30_000);

      // Removing the broker turns the observer off: the broker hears it go offline.
      const before = published.length;
      await brokers.deleteBroker(ctx, broker.id);
      await waitFor(async () =>
        published.slice(before).some((p) => p.topic === statusTopic && p.body.status === "offline"),
      );
      expect(
        await db.select().from(radioObserverBrokers).where(eq(radioObserverBrokers.radioId, radio.id)),
      ).toEqual([]);
    } finally {
      await new Promise<void>((r) => aedes.close(() => r()));
      await new Promise<void>((r) => mqttServer.close(() => r()));
    }
  }, 120_000);
});

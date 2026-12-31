// Edges that run on the radio itself (MeshCore firmware), against real Postgres and Redis: the radio
// attaches itself, and the server sends a device nothing it cannot take.
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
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
  radioObserverBrokers,
  radios,
  repeaters,
  users,
  type Database,
} from "@atalaya/db";
import { OBSERVER_SERVICES } from "@atalaya/driver-meshcore";
import { setSimulatedNetwork } from "@atalaya/driver-meshcore/edge";
import { runMigrations } from "@atalaya/db/migrate";
import { startTestDatabase } from "@atalaya/db/testing";
import {
  decodeFromServer,
  EDGE_WS_PATH,
  encode,
  COMPUTER_EDGE_PROTOCOL_VERSION,
  type RadioInfo,
  type EdgeDevice,
  type Message,
  type Payload,
} from "@atalaya/protocol";
import type * as DriverCore from "@atalaya/driver-core";
import { and, asc, eq } from "drizzle-orm";
import { Redis } from "ioredis";
import pino from "pino";
import { GenericContainer, type StartedTestContainer } from "testcontainers";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";

// Steps are still tried again after no reply, with a short pause instead of 5 s.
vi.mock("@atalaya/driver-core", async (actual) => ({
  ...(await actual<typeof DriverCore>()),
  STEP_RETRY: { times: 3, delayMs: 200 },
}));
import { createGateway, type Gateway } from "@/server/gateway/gateway";
import { sealKeyFrom } from "@/server/secrets";
import { deviceRadio } from "@/server/services/device-radio";
import * as brokers from "@/server/services/brokers";
import * as cli from "@/server/services/cli";
import * as cfg from "@/server/services/config";
import * as svc from "@/server/services/edges";
import * as device from "@/server/services/radio-device";
import * as reps from "@/server/services/repeaters";
import { pendingNotifications } from "@/server/notifications/queue";
import { startDockerEdge } from "./docker-edge";
import { companionConsole, heltecV4, startSimulatedDevice, type SimulatedDevice } from "./simulated-device";

let pg: StartedPostgreSqlContainer;
let redisC: StartedTestContainer;
let db: Database;
let redis: Redis;
let sub: Redis;
let gateway: Gateway;
let server: Server;
let url: string;
let ctx: svc.Ctx;
const running: { stop(): void }[] = [];

const newKey = () => randomBytes(32).toString("hex");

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
  sub = redis.duplicate();
  const sealKey = sealKeyFrom("integration-test-secret-integration-test-secret");
  const userId = randomUUID();
  await db.insert(users).values({ id: userId, name: "Operator", email: "op@example.com", username: "op" });
  ctx = { db, redis, userId, sealKey };
  gateway = createGateway({ db, redis, subscriber: sub, logger: pino({ level: "silent" }), sealKey });
  server = createServer((_req, res) => res.writeHead(404).end());
  server.on("upgrade", (req, socket, head) => void gateway.handleUpgrade(req, socket, head));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}${EDGE_WS_PATH}`;
});

afterEach(() => {
  for (const d of running.splice(0)) d.stop();
});

afterAll(async () => {
  await gateway?.close();
  server?.close();
  sub?.disconnect();
  await db?.$client.end();
  redis?.disconnect();
  await Promise.all([pg?.stop(), redisC?.stop()]);
});

async function waitFor<T>(
  fn: () => Promise<T | undefined | null | false> | T | undefined | false,
  ms = 10_000,
) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 25));
  }
}

const start = (...args: Parameters<typeof startSimulatedDevice> extends [string, ...infer R] ? R : never) => {
  const d = startSimulatedDevice(url, ...args);
  running.push(d);
  return d;
};
const radiosOf = (edgeId: string) => db.select().from(radios).where(eq(radios.edgeId, edgeId));
const edgeRow = async (id: string) => (await db.select().from(edges).where(eq(edges.id, id)))[0]!;
const commandRow = async (id: string) => (await db.select().from(commands).where(eq(commands.id, id)))[0]!;
const connected = (edgeId: string) =>
  waitFor(async () => (await radiosOf(edgeId)).find((r) => r.linkStatus === "connected"));
const syncs = (messages: Message[]) => messages.flatMap((m) => (m.type === "radio.sync" ? [m.payload] : []));
const stateOf = async (edgeId: string) => (await deviceRadio(db, await edgeRow(edgeId)))?.state;

/** An edge on a computer, at the level of its messages. */
function startComputer(key: string, protocolVersion: number) {
  const received: Message[] = [];
  const ws = new WebSocket(url, { headers: { authorization: `Bearer ${key}` } });
  ws.on("open", () =>
    ws.send(
      encode("hello", {
        protocolVersion,
        agentVersion: "test",
        technologies: ["meshcore"],
        serialPorts: [],
        radioSetVersion: 0,
      }),
    ),
  );
  ws.on("message", (raw) => received.push(decodeFromServer(raw.toString())));
  running.push({ stop: () => ws.close() });
  return { received };
}

/** A radio another edge has over USB, with a repeater. */
async function usbRadio(edgeId: string, publicKey: string) {
  const [radio] = await db
    .insert(radios)
    .values({
      edgeId,
      ownerId: ctx.userId,
      name: "Shed radio",
      technology: "meshcore",
      transport: "usb",
      transportConfig: { kind: "usb", path: "/dev/ttyACM0" },
      status: "active",
      selfPublicKey: publicKey,
      settings: { pathHashSize: 2 },
    })
    .returning();
  const [repeater] = await db
    .insert(repeaters)
    .values({
      radioId: radio!.id,
      ownerId: ctx.userId,
      publicKey: newKey(),
      name: "Summit",
      technology: "meshcore",
      status: "ready",
    })
    .returning();
  return { radio: radio!, repeater: repeater! };
}

/** Commands for the radio fail at once, and the edge that is there now hears of none. */
async function getsNoCommands(received: Message[], radioId: string, why: RegExp) {
  const targetPublicKey = newKey();
  for (const input of [
    { kind: "enrol", operations: [{ kind: "enrol" }], targetPublicKey, secret: "hunter2" },
    { kind: "cli", operations: [{ kind: "cli", command: "password hunter2" }], targetPublicKey },
    { kind: "reboot", operations: [{ kind: "reboot" }] },
  ] satisfies Omit<svc.CommandInput, "radioId">[]) {
    const { command } = await svc.requestCommand(ctx, { radioId, ...input });
    const row = await waitFor(async () => {
      const r = await commandRow(command.id);
      return r.completedAt && r;
    });
    expect(row).toMatchObject({ status: "failed", error: expect.stringMatching(why), attempts: 0 });
  }
  expect(received.map((m) => m.type).filter((t) => t === "cmd.request" || t === "credential.set")).toEqual(
    [],
  );
}

describe("a device's own radio", () => {
  it("attaches itself on the first connection, in use at once and in the first sync", async () => {
    const { edge, key } = await svc.createEdge(ctx, "V4");
    const publicKey = newKey();
    const device = start(key, heltecV4(publicKey));
    const radio = await connected(edge.id);
    expect(radio).toMatchObject({
      name: "Ridge companion",
      transport: "onboard",
      transportConfig: { kind: "onboard" },
      status: "active",
      selfPublicKey: publicKey,
      selfInfo: { firmware: "1.19.0", radio: { freqMHz: 910.525 } },
    });
    expect(syncs(device.received)[0]).toMatchObject({
      version: 1,
      radios: [{ radioId: radio.id, transport: { kind: "onboard" }, publicKey }],
    });
    expect((await edgeRow(edge.id)).device).toMatchObject({ board: "Heltec V4 OLED" });
    const audit = await db
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.resourceId, radio.id), eq(auditEvents.action, "radio.attached")));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorKind: "edge", details: { edgeId: edge.id } });
  });

  it("keeps the owner's name when it connects again, and what the device says now", async () => {
    const { edge, key } = await svc.createEdge(ctx, "V4 again");
    const publicKey = newKey();
    const first = start(key, heltecV4(publicKey));
    const radio = await connected(edge.id);
    first.stop();
    await first.closed;
    await db.update(radios).set({ name: "My ridge" }).where(eq(radios.id, radio.id));
    const v4 = heltecV4(publicKey);
    start(key, { ...v4, radio: { ...v4.radio, name: "Renamed there", firmware: "1.20.0" } });
    const now = await waitFor(async () =>
      (await radiosOf(edge.id)).find((r) => r.selfInfo?.firmware === "1.20.0"),
    );
    expect(now).toMatchObject({ id: radio.id, name: "My ridge" });
    expect(await radiosOf(edge.id)).toHaveLength(1);
  });

  it("stays away once its owner removed it, until they attach it again", async () => {
    const { edge, key } = await svc.createEdge(ctx, "V4 removed");
    const v4 = heltecV4(newKey());
    const first = start(key, v4);
    const radio = await connected(edge.id);
    await svc.removeRadio(ctx, radio.id);
    first.stop();
    await first.closed;
    const second = start(key, v4);
    await waitFor(() => syncs(second.received).length > 0);
    expect(syncs(second.received)[0]!.radios).toEqual([]);
    expect(await radiosOf(edge.id)).toEqual([]);
    expect(await stateOf(edge.id)).toBe("removed");

    await svc.attachDeviceRadio(ctx, edge.id);
    expect((await connected(edge.id)).selfPublicKey).toBe(v4.radio.publicKey);
    expect(await stateOf(edge.id)).toBe("attached");
    await expect(svc.attachDeviceRadio(ctx, edge.id)).rejects.toThrow(/attached already/);
  });

  it("is not taken from another edge until its owner moves it, with its repeaters", async () => {
    const publicKey = newKey();
    const old = await svc.createEdge(ctx, "Pi in the shed");
    const { radio, repeater } = await usbRadio(old.edge.id, publicKey);
    const pi = startComputer(old.key, COMPUTER_EDGE_PROTOCOL_VERSION);
    await waitFor(() => syncs(pi.received).length > 0);

    const { edge, key } = await svc.createEdge(ctx, "V4 moved");
    const device = start(key, heltecV4(publicKey));
    await waitFor(() => syncs(device.received).length > 0);
    expect(await radiosOf(edge.id)).toEqual([]);
    expect(await deviceRadio(db, await edgeRow(edge.id))).toEqual({
      state: "elsewhere",
      radioId: radio.id,
      name: "Shed radio",
      edgeId: old.edge.id,
      edgeName: "Pi in the shed",
    });

    expect(await svc.attachDeviceRadio(ctx, edge.id)).toMatchObject({
      moved: true,
      movedFrom: "Pi in the shed",
    });
    expect(await connected(edge.id)).toMatchObject({
      id: radio.id,
      name: "Shed radio",
      transport: "onboard",
      settings: { pathHashSize: 2 },
    });
    // The edge it left lets go of it.
    await waitFor(() => syncs(pi.received).at(-1)?.radios.length === 0);
    const [kept] = await db.select().from(repeaters).where(eq(repeaters.id, repeater.id));
    expect(kept).toMatchObject({ radioId: radio.id, status: repeater.status });
  });

  it("is not used when the device has another key", async () => {
    const { edge, key } = await svc.createEdge(ctx, "V4 swapped");
    const first = start(key, heltecV4(newKey()));
    const radio = await connected(edge.id);
    first.stop();
    await first.closed;
    const other = start(key, heltecV4(newKey()));
    await waitFor(() => syncs(other.received).length > 0);
    expect(syncs(other.received)[0]!.radios).toEqual([]);
    expect((await radiosOf(edge.id))[0]).toMatchObject({
      id: radio.id,
      selfPublicKey: radio.selfPublicKey,
      linkStatus: "error",
      linkError: expect.stringContaining("not the one this radio had"),
    });
    expect(await stateOf(edge.id)).toBe("changed");
    // Nor does it get what was meant for the radio that was here, a password least of all.
    await getsNoCommands(other.received, radio.id, /not the one this radio had/);
    await expect(device.readDevice(ctx, radio.id)).rejects.toThrow(/not the one this radio had/);
    await expect(svc.attachDeviceRadio(ctx, edge.id)).rejects.toThrow(/Remove that radio first/);
  });

  it("is attached once when the device says hello twice at the same time", async () => {
    const { edge, key } = await svc.createEdge(ctx, "V4 twice");
    const v4 = heltecV4(newKey());
    start(key, v4);
    start(key, v4);
    await waitFor(async () => (await radiosOf(edge.id)).length > 0);
    await waitFor(async () => (await stateOf(edge.id)) === "attached");
    expect(await radiosOf(edge.id)).toHaveLength(1);
  });
});

describe("an edge whose key moves between a device and a computer", () => {
  it("sends neither a radio it cannot reach, and says why", async () => {
    const { edge, key } = await svc.createEdge(ctx, "Both");
    const first = start(key, heltecV4(newKey()));
    const own = await connected(edge.id);
    first.stop();
    await first.closed;
    // An edge from before devices closes its connection on a transport it does not know.
    const computer = startComputer(key, COMPUTER_EDGE_PROTOCOL_VERSION);
    await waitFor(() => syncs(computer.received).length > 0);
    expect(syncs(computer.received)[0]!.radios).toEqual([]);
    expect((await edgeRow(edge.id)).device).toBeNull();
    expect((await radiosOf(edge.id))[0]).toMatchObject({
      id: own.id,
      linkStatus: "error",
      linkError: expect.stringContaining("runs on a computer"),
    });
    await getsNoCommands(computer.received, own.id, /runs on a computer/);
  });

  it("offers a device that was on USB here its built-in connection", async () => {
    const publicKey = newKey();
    const { edge, key } = await svc.createEdge(ctx, "Was USB");
    const { radio } = await usbRadio(edge.id, publicKey);
    const device = start(key, heltecV4(publicKey));
    await waitFor(() => syncs(device.received).length > 0);
    expect(syncs(device.received)[0]!.radios).toEqual([]);
    expect(await deviceRadio(db, await edgeRow(edge.id))).toMatchObject({
      state: "elsewhere",
      edgeId: edge.id,
    });
    expect(await svc.attachDeviceRadio(ctx, edge.id)).toMatchObject({ moved: true, movedFrom: null });
    expect(await connected(edge.id)).toMatchObject({ id: radio.id, transport: "onboard" });
  });

  it("refuses to add or test a radio the edge cannot have", async () => {
    const { edge, key } = await svc.createEdge(ctx, "No others");
    const usb = {
      name: "x",
      technology: "meshcore",
      transport: { kind: "usb", path: "/dev/ttyACM0" },
    } as const;
    const onboard = { ...usb, transport: { kind: "onboard" } } as const;
    await expect(svc.createRadio(ctx, edge.id, onboard)).rejects.toThrow(/attaches itself/);
    await expect(svc.attachDeviceRadio(ctx, edge.id)).rejects.toThrow(/no radio of its own/);
    const before = await svc.createRadio(ctx, edge.id, usb);
    start(key, heltecV4(newKey()));
    await connected(edge.id);
    await expect(svc.createRadio(ctx, edge.id, usb)).rejects.toThrow(/only its own radio/);
    await expect(svc.testRadio(ctx, before.id)).rejects.toThrow(/only its own radio/);
  });
});

describe("what a device cannot take", () => {
  async function attached(over: Parameters<typeof heltecV4>[1] = {}) {
    const { edge, key } = await svc.createEdge(ctx, "Limits");
    const device = start(key, heltecV4(newKey(), over));
    return { edge, device, radio: await connected(edge.id) };
  }
  const finished = async (id: string) =>
    waitFor(async () => {
      const row = await commandRow(id);
      return row.completedAt && row;
    });
  /** Commands for other nodes: a device that connects is asked about itself too. */
  const requests = (d: SimulatedDevice) =>
    d.received.filter(
      (m) =>
        m.type === "cmd.request" &&
        (m.payload.target || m.payload.operations.some((o) => ["discover", "enrol"].includes(o.kind))),
    );
  const get = (n: number, command = "get name") =>
    Array.from({ length: n }, () => ({ kind: "cli", command }) as const);

  it("sends a command within its limits, and fails one beyond them without sending it", async () => {
    const { device, radio } = await attached({ maxOperations: 4, maxFrameBytes: 4096 });
    const request = (operations: Payload<"cmd.request">["operations"]) =>
      svc.requestCommand(ctx, {
        radioId: radio.id,
        kind: "config.read",
        operations,
        targetPublicKey: newKey(),
      });
    const fits = await request(get(4));
    expect((await finished(fits.command.id)).status).toBe("succeeded");
    expect(requests(device)).toHaveLength(1);
    for (const operations of [get(5), get(4, "x".repeat(1200))]) {
      const { command } = await request(operations);
      expect(await finished(command.id)).toMatchObject({
        status: "failed",
        error: "This device cannot take a command this large.",
      });
    }
    expect(requests(device)).toHaveLength(1);
  });

  it("gets no password for a command it is refused", async () => {
    const { device, radio } = await attached({ features: [] });
    const { command } = await svc.requestCommand(ctx, {
      radioId: radio.id,
      kind: "enrol",
      operations: [{ kind: "enrol" }],
      targetPublicKey: newKey(),
      secret: "hunter2",
    });
    expect(await finished(command.id)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("cannot reach other nodes"),
    });
    const discover = await svc.requestCommand(ctx, {
      radioId: radio.id,
      kind: "discover",
      operations: [{ kind: "discover" }],
    });
    expect((await finished(discover.command.id)).status).toBe("failed");
    expect(device.received.map((m) => m.type)).not.toContain("credential.set");
    expect(requests(device)).toHaveLength(0);
  });

  it("gets MQTT brokers only if it takes them from the server", async () => {
    const broker = await brokers.createBroker(ctx, {
      name: "Plain",
      url: "mqtts://mqtt.example.org:8883",
      auth: "password",
      username: "observer",
      password: "broker-pass",
    });
    const choice = { region: "aus", brokerIds: [broker.id] };
    const takes = await attached();
    await brokers.setRadioObserver(ctx, takes.radio.id, choice);
    await waitFor(async () => (await radiosOf(takes.edge.id))[0]!.observerStatus[0]?.state === "connected");
    expect(syncs(takes.device.received).at(-1)!.radios[0]!.observer).toEqual({
      region: "AUS",
      brokers: [
        {
          brokerId: broker.id,
          url: broker.url,
          auth: { kind: "password", username: "observer", password: "broker-pass" },
        },
      ],
    });
    await brokers.setRadioObserver(ctx, takes.radio.id, { region: null, brokerIds: [] });
    await waitFor(() => !syncs(takes.device.received).at(-1)!.radios[0]!.observer);

    const older = await attached({ observer: undefined });
    await expect(brokers.setRadioObserver(ctx, older.radio.id, choice)).rejects.toThrow(
      /only to the brokers set on the device/,
    );
    // Chosen while its radio was on another edge.
    await db.insert(radioObserverBrokers).values({ radioId: older.radio.id, brokerId: broker.id });
    await db.update(radios).set({ observerRegion: "AUS" }).where(eq(radios.id, older.radio.id));
    const before = syncs(older.device.received).length;
    await svc.bumpRadioSet(ctx, older.edge.id);
    await waitFor(() => syncs(older.device.received).length > before);
    expect(syncs(older.device.received).at(-1)!.radios[0]!.observer).toBeUndefined();
  });

  it("publishes to a known service, whose broker is added once and only if the device takes it", async () => {
    const { device, radio } = await attached();
    const named = async (name: string) =>
      (await brokers.listBrokers(ctx)).filter((b) => b.name === name || b.url.includes("meshsonar"));
    const add = (service: string, region = "AUS", brokerIds: string[] = []) =>
      brokers.setRadioObserverWithService(ctx, radio.id, { region, brokerIds, service });

    await expect(add("meshsonar", "TEST")).rejects.toThrow(/region TEST/);
    await expect(add("no such service")).rejects.toThrow(/not known/);
    // One that gives each user a login needs it first.
    await expect(add("inwmesh")).rejects.toThrow(/not known/);
    expect(await named("meshsonar")).toEqual([]);

    const first = await add("meshsonar");
    expect(first.added).toMatchObject({ name: "meshsonar", auth: "token" });
    await waitFor(() => syncs(device.received).at(-1)?.radios[0]?.observer);
    expect(syncs(device.received).at(-1)!.radios[0]!.observer!.brokers).toEqual([
      {
        brokerId: first.brokerIds[0],
        url: "wss://mqtt.meshsonar.com:443/mqtt",
        auth: { kind: "token", audience: "mqtt.meshsonar.com" },
      },
    ]);
    // The user's own broker for it is used again, also under another name and spelling.
    await brokers.updateBroker(ctx, first.brokerIds[0]!, {
      name: "Sonar",
      url: "wss://MQTT.meshsonar.com/mqtt",
      auth: "token",
      tokenAudience: "mqtt.meshsonar.com",
    });
    const second = await add("meshsonar");
    expect(second).toMatchObject({ added: null, brokerIds: first.brokerIds });
    expect(await named("meshsonar")).toHaveLength(1);

    // One whose observers share a login brings it. It is stored sealed, like any other.
    const { login } = OBSERVER_SERVICES.find((s) => s.name === "ctmesh")!;
    const shared = await add("ctmesh");
    expect(shared.added).toMatchObject({ name: "ctmesh", auth: "password", username: login!.username });
    expect((await brokers.listBrokers(ctx)).find((b) => b.name === "ctmesh")).toMatchObject({
      hasPassword: true,
    });
    await waitFor(
      () => syncs(device.received).at(-1)?.radios[0]?.observer?.brokers[0]?.brokerId === shared.brokerIds[0],
    );
    expect(syncs(device.received).at(-1)!.radios[0]!.observer!.brokers).toEqual([
      {
        brokerId: shared.brokerIds[0],
        url: "mqtt://mqtt.ctmesh.org:1883",
        auth: { kind: "password", ...login },
      },
    ]);

    // Someone else's radio stays theirs.
    const stranger = { ...ctx, userId: randomUUID() };
    await expect(
      brokers.setRadioObserverWithService(stranger, radio.id, {
        region: "AUS",
        brokerIds: [],
        service: "comchan",
      }),
    ).rejects.toThrow(/Radio not found/);
  });

  it("offers a computer no service that only a device can publish to", () => {
    const names = (d: EdgeDevice | null) => brokers.servicesFor(d).map((s) => s.name);
    expect(names(null)).toContain("comchan");
    expect(names(null)).not.toContain("waev");
    expect(names(heltecV4(newKey()))).toContain("waev");
    expect(names(null)).toContain("marwoj");
    expect(names(null)).not.toContain("inwmesh");
  });

  it("is refused brokers it has no room for, and is not sent one that grew too long", async () => {
    const { device, edge, radio } = await attached();
    const add = (name: string, over: Partial<brokers.BrokerInput> = {}) =>
      brokers.createBroker(ctx, { name, url: "wss://mqtt.example.org/mqtt", auth: "none", ...over });
    const choose = (chosen: { id: string }[], region = "AUS") =>
      brokers.setRadioObserver(ctx, radio.id, { region, brokerIds: chosen.map((b) => b.id) });
    const plain = await add("Plain");
    const url = `wss://${"x".repeat(60)}.example.org/mqtt`;
    for (const [over, why] of [
      [{ url }, /^Odd: Its address is too long .* 63/],
      [{ auth: "password", username: "u".repeat(32) }, /^Odd: Its username is too long .* 31/],
      [{ auth: "token" }, /^Odd: This device needs the token's audience/],
      [{ auth: "token", tokenAudience: "a".repeat(64) }, /^Odd: Its audience is too long .* 63/],
    ] as const)
      await expect(choose([plain, await add("Odd", over)])).rejects.toThrow(why);
    await expect(choose([plain], "test")).rejects.toThrow(/region TEST/);
    const many = await Promise.all([1, 2, 3, 4, 5].map((n) => add(`Many ${n}`)));
    await expect(choose([plain, ...many])).rejects.toThrow(/5 brokers at most/);

    await choose(many);
    const sent = () =>
      syncs(device.received)
        .at(-1)
        ?.radios[0]?.observer?.brokers.map((b) => b.brokerId);
    await waitFor(() => sent()?.length === 5);
    await brokers.updateBroker(ctx, many[0]!.id, { name: "Many 1", url, auth: "none" });
    await waitFor(() => sent()?.length === 4);
    expect(sent()).not.toContain(many[0]!.id);
    const v4 = (await edgeRow(edge.id)).device as EdgeDevice;
    const longer = { ...many[0]!, url };
    expect(brokers.deviceBrokerProblems(v4, "AUS", [longer, ...many.slice(1)])).toEqual(
      new Map([[longer.id, expect.stringContaining("address is too long")]]),
    );
    // An edge on a computer has no such limits.
    expect(brokers.deviceBrokerProblems(null, "TEST", [longer]).size).toBe(0);
  });
});

describe("a device managed as its own radio", () => {
  const radioRow = async (id: string) => (await db.select().from(radios).where(eq(radios.id, id)))[0]!;
  const done = (id: string) =>
    waitFor(async () => {
      const row = await commandRow(id);
      return row.settledAt && row;
    });
  const config = async (id: string) => device.deviceConfigOf(await radioRow(id))!;
  const finishedChange = (id: string) =>
    waitFor(async () => {
      const change = device.deviceChangeOf(await radioRow(id));
      return change && change.status !== "applying" && change;
    });
  async function managed(over: Record<string, string> = {}) {
    const { edge, key } = await svc.createEdge(ctx, "Managed");
    const console = companionConsole(over);
    const v4 = heltecV4(newKey());
    const running = start(key, v4, console.answer);
    const radio = await connected(edge.id);
    await waitFor(async () => device.deviceConfigOf(await radioRow(radio.id)));
    await waitFor(async () => device.deviceStatusOf(await radioRow(radio.id)));
    return { edge, key, v4, console, running, radio };
  }

  it("is asked for its settings and status when it first connects, not each time", async () => {
    const { edge, key, v4, console, running, radio } = await managed();
    const { config: read } = await config(radio.id);
    expect(read).toMatchObject({
      firmware: "1.19.0",
      board: "Heltec V4 OLED",
      complete: true,
      values: {
        name: "Ridge companion",
        "radio.freq": 910.525,
        "radio.sf": 7,
        tx: 22,
        cad: true,
        gps: false,
        "tz.offset": -6,
        "wifi.ssid": "home",
      },
      fields: { "radio.fem.rxgain": { status: "unsupported" } },
    });
    expect(device.deviceStatusOf(await radioRow(radio.id))!.values).toMatchObject({
      batteryMv: 4123,
      noiseFloor: -101,
      uptimeS: 3700,
    });
    // It is the device itself: no login, and no target.
    const asked = running.received.flatMap((m) => (m.type === "cmd.request" ? [m.payload] : []));
    expect(asked.every((r) => !r.target && r.operations.every((o) => o.kind !== "login"))).toBe(true);

    const before = console.lines.length;
    running.stop();
    await running.closed;
    const again = start(key, v4, console.answer);
    await waitFor(() => syncs(again.received).length > 0);
    await waitFor(async () => (await edgeRow(edge.id)).status === "online");
    await new Promise((r) => setTimeout(r, 300));
    expect(console.lines).toHaveLength(before);
  });

  it("changes settings, reads them back, and says which wait for a restart", async () => {
    const { console, radio } = await managed();
    const base = await config(radio.id);
    const change = (values: Record<string, unknown>, confirm?: string) =>
      device.applyDeviceConfig(ctx, radio.id, {
        baseId: base.id,
        base: base.config.values,
        values,
        ...(confirm ? { confirm } : {}),
      });
    expect(await change({ tx: "99" })).toMatchObject({ ok: false, fieldErrors: { tx: expect.any(String) } });
    expect(await change({ "radio.sf": "8" })).toEqual({
      ok: false,
      fieldErrors: { confirm: "Type Ridge companion to confirm." },
    });
    await expect(change({ tx: "22" })).rejects.toThrow(/Nothing changed/);

    const values = { "radio.sf": "8", gps: true, "int.thresh": "14", "wifi.pwd": "correct horse" };
    expect(await change(values, "Ridge companion")).toMatchObject({ ok: true });
    const finished = await finishedChange(radio.id);
    expect(finished.status).toBe("applied");
    expect(finished.changes.map((c) => [c.key, c.outcome])).toEqual([
      ["gps", "applied"],
      ["radio.sf", "applied"],
      ["int.thresh", "applied"],
      ["wifi.pwd", "applied"],
    ]);
    expect(console.settings.radio).toBe("910.525,62.5,8,5");
    expect(console.lines).toContain("set wifi.pwd correct horse");
    expect((await config(radio.id)).config.values).toMatchObject({ "radio.sf": 8, gps: true, tx: 22 });
    // The password is nowhere on record.
    const kept = JSON.stringify([
      await radioRow(radio.id),
      await db.select().from(commands).where(eq(commands.radioId, radio.id)),
      await db.select().from(auditEvents).where(eq(auditEvents.resourceId, radio.id)),
    ]);
    expect(kept).not.toContain("correct horse");

    const waiting = async () =>
      device.waitingForRestart(finished, await device.lastRestart(db, radio.id), null).sort();
    expect(await waiting()).toEqual(["Password", "Spreading factor"]);
    await done((await device.restartDevice(ctx, radio.id)).id);
    expect(console.restarts()).toBe(1);
    expect(await waiting()).toEqual([]);
  });

  it("shows what moved under an edit instead of sending it", async () => {
    const { console, radio } = await managed();
    const base = await config(radio.id);
    console.settings.tx = "10";
    console.settings.af = "3.0";
    await done((await device.readDevice(ctx, radio.id)).id);
    const edit = { baseId: base.id, base: base.config.values, confirm: radio.name };
    const before = console.lines.length;
    expect(await device.applyDeviceConfig(ctx, radio.id, { ...edit, values: { tx: "20" } })).toEqual({
      ok: false,
      conflicts: [{ key: "tx", label: "TX power", base: 22, current: 10, yours: 20 }],
    });
    expect(console.lines).toHaveLength(before);
    // What nobody else touched goes through.
    expect(await device.applyDeviceConfig(ctx, radio.id, { ...edit, values: { cad: false } })).toMatchObject({
      ok: true,
    });
    await finishedChange(radio.id);
    expect(console.settings.cad).toBe("off");
  });

  it("runs console lines, asks before risky ones, and reads back what they set", async () => {
    const { console, radio } = await managed();
    const first = await device.runDeviceCli(ctx, radio.id, "get radio");
    expect(first).toMatchObject({ status: "sent", classification: "read" });
    for (const line of ["set radio 910.525,62.5,9,5", "set wifi.ssid other", "reboot"])
      expect(await device.runDeviceCli(ctx, radio.id, line)).toEqual({
        status: "confirm",
        classification: "dangerous",
        command: line,
        repeaterName: "Ridge companion",
      });
    await device.runDeviceCli(ctx, radio.id, "set af 2");
    await waitFor(async () => (await config(radio.id)).config.values.af === 2);
    // Read again: only that setting.
    expect(console.lines.slice(-3)).toEqual(["set af 2", "ver", "get af"]);
    const log = await device.deviceCliLog(ctx, radio.id);
    expect(log.map((l) => [l.command, l.reply])).toEqual([
      ["get radio", "> 910.525,62.5,7,5"],
      ["set af 2", "OK"],
    ]);
  });

  it("is offered newer firmware, updates once, and says how that went", async () => {
    const { edge, key, v4, console, running, radio } = await managed();
    const notice = async () =>
      device.deviceUpdate(db, await radioRow(radio.id), (await edgeRow(edge.id)).device);
    const comeBack = async (before: SimulatedDevice, over: Partial<EdgeDevice>) => {
      before.stop();
      await before.closed;
      const again = start(key, { ...v4, features: ["nodes", "update"], ...over }, console.answer);
      await waitFor(() => again.received.some((m) => m.type === "radio.sync"));
      await waitFor(async () => (await radioRow(radio.id)).linkStatus === "connected");
      return again;
    };
    // Firmware that cannot update itself.
    expect(await notice()).toBeNull();
    await expect(device.updateDevice(ctx, radio.id)).rejects.toThrow(/cannot be updated from here/);

    const found = { ...v4.radio, update: { checkedAt: Date.now(), version: "1.20.0" } };
    let now = await comeBack(running, { radio: { ...found, update: { checkedAt: Date.now() } } });
    await expect(device.updateDevice(ctx, radio.id)).rejects.toThrow(/no newer firmware/);
    now = await comeBack(now, { radio: { ...found, update: { ...found.update, cable: true } } });
    await expect(device.updateDevice(ctx, radio.id)).rejects.toThrow(/cable/);
    now = await comeBack(now, { radio: found });
    expect(await notice()).toEqual({ state: "available", version: "1.20.0", how: "here" });
    // Its owner hears once, however often it connects.
    const told = async () =>
      (await pendingNotifications(redis)).filter(
        (j) => j.event === "radio.update_available" && j.resource?.id === radio.id,
      );
    await waitFor(async () => (await told()).length > 0);
    expect(await told()).toMatchObject([
      { details: { radioName: "Ridge companion", firmware: "1.19.0", version: "1.20.0" } },
    ]);

    const other = { ...ctx, userId: randomUUID() };
    await expect(device.updateDevice(other, radio.id)).rejects.toThrow(/not found/i);
    const { id } = await device.updateDevice(ctx, radio.id);
    await expect(device.updateDevice(ctx, radio.id)).rejects.toThrow(/being updated already/);
    expect((await done(id)).operations).toEqual([{ kind: "update", from: "1.19.0", to: "1.20.0" }]);
    expect(await notice()).toEqual({ state: "installing", to: "1.20.0" });
    expect(console.updates()).toBe(1);

    // It comes back with the reason, and is asked again.
    now = await comeBack(now, { radio: { ...found, update: { ...found.update, failed: "no answer" } } });
    await waitFor(async () => (await notice())?.state === "failed");
    expect(await notice()).toMatchObject({ error: "no answer", retry: true });
    await done((await device.updateDevice(ctx, radio.id)).id);
    expect(await notice()).toMatchObject({ state: "installing" });

    // It comes back with the new firmware, whose settings are read again.
    const lines = console.lines.length;
    now = await comeBack(now, { radio: { ...v4.radio, firmware: "1.20.0", update: {} } });
    await waitFor(async () => (await notice())?.state === "updated");
    expect(console.updates()).toBe(2);
    expect(console.lines.length).toBeGreaterThanOrEqual(lines);
    const audited = await db.select().from(auditEvents).where(eq(auditEvents.commandId, id));
    expect(audited.map((a) => a.action)).toContain("radio.update");
    // Out of its owner's hands: shown, not offered.
    now = await comeBack(now, {
      features: ["nodes"],
      radio: { ...v4.radio, firmware: "1.20.0", update: { version: "1.21.0" } },
    });
    await waitFor(async () => (await notice())?.state === "available");
    expect(await notice()).toMatchObject({ how: "console" });
    now.stop();
  });

  it("is one change at a time, and only for its owner on a device that is there", async () => {
    const { edge, running, radio } = await managed();
    const base = await config(radio.id);
    const change = (cad: boolean) =>
      device.applyDeviceConfig(ctx, radio.id, { baseId: base.id, base: base.config.values, values: { cad } });
    const both = await Promise.allSettled([change(false), change(false)]);
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    await finishedChange(radio.id);

    const other = { ...ctx, userId: randomUUID() };
    await expect(device.readDevice(other, radio.id)).rejects.toThrow(/not found/i);
    await expect(device.runDeviceCli(other, radio.id, "ver")).rejects.toThrow(/not found/i);
    await expect(device.deviceCliLog(other, radio.id)).rejects.toThrow(/not found/i);

    running.stop();
    await running.closed;
    await waitFor(async () => (await edgeRow(edge.id)).status === "offline");
    await expect(device.checkDevice(ctx, radio.id)).rejects.toThrow(/offline/);

    const computer = await svc.createEdge(ctx, "Computer");
    const { radio: usb } = await usbRadio(computer.edge.id, newKey());
    await expect(device.readDevice(ctx, usb.id)).rejects.toThrow(/cannot be managed from here/);
  });
});

// The firmware's own code, built for this computer. In the MeshCore repository:
//   pio run -e native_atalaya_device
// then set ATALAYA_FIRMWARE_DEVICE to .pio/build/native_atalaya_device/program.
const program = process.env.ATALAYA_FIRMWARE_DEVICE;
describe.skipIf(!program)("the firmware's edge, as a program", () => {
  function startProgram(key: string, publicKey: string, name = "Shed ⛰", self = "full", more = {}) {
    const child = spawn(program!, [], {
      env: {
        NODE_ENV: "test",
        ATALAYA_URL: url,
        ATALAYA_API_KEY: key,
        ATALAYA_PUBLIC_KEY: publicKey,
        ATALAYA_NAME: name,
        ATALAYA_SELF: self,
        ...more,
      },
      stdio: ["pipe", "pipe", "inherit"],
    });
    /** The link's states, and apart from them what the device did. */
    const states: string[] = [];
    const did: string[] = [];
    child.stdout.on("data", (d: Buffer) => {
      for (const line of d.toString().trim().split("\n"))
        (/^(ran: |slots:|restart$|update$|air: |app: )/.test(line) ? did : states).push(line);
    });
    running.push({ stop: () => void child.kill() });
    const tell = (line: string) => void child.stdin.write(`${line}\n`);
    return { states, did, rename: tell, tell };
  }

  it("logs in, shows its radio, and says when that is renamed", async () => {
    const { edge, key } = await svc.createEdge(ctx, "program");
    const publicKey = newKey();
    const device = startProgram(key, publicKey);
    expect(await connected(edge.id)).toMatchObject({
      name: "Shed ⛰",
      transport: "onboard",
      status: "active",
      selfPublicKey: publicKey,
      linkError: null,
    });
    await waitFor(async () => (await edgeRow(edge.id)).radioSetAppliedVersion === 1);
    // Its contact list is set like any other radio's: repeaters only, the oldest replaced.
    await waitFor(async () => {
      const info = (await radiosOf(edge.id))[0]!.selfInfo as RadioInfo | null;
      return info?.contacts?.policy === "applied";
    });
    // What the server keeps is what the firmware sent, checked by its own schema.
    expect((await radiosOf(edge.id))[0]!.selfInfo).toEqual({
      publicKey,
      name: "Shed ⛰",
      firmware: "v1.19.0-virtual",
      model: "Virtual device",
      radio: { freqMHz: 910.525, bwKHz: 62.5, sf: 7, cr: 5, txPowerDbm: 22 },
      contacts: { max: 350, autoAdd: ["repeater"], overwriteOldest: true, policy: "applied" },
      pathHashSize: 1,
    });
    device.rename('Barn "2"');
    await waitFor(async () => (await radiosOf(edge.id))[0]!.selfInfo?.name === 'Barn "2"');
    expect(device.states).toEqual(["connecting", "online"]);
  });

  it("stops for a replaced key, and stands back for another edge with its key", async () => {
    const { edge, key } = await svc.createEdge(ctx, "program 2");
    const first = startProgram(key, newKey());
    await waitFor(() => first.states.at(-1) === "online");
    const second = startProgram(key, newKey());
    await waitFor(() => first.states.at(-1) === "connecting: another edge connected with this key");
    await waitFor(() => second.states.at(-1) === "online");
    await svc.rotateEdgeKey(ctx, edge.id);
    await waitFor(() => second.states.at(-1)?.startsWith("key refused"));
    const third = startProgram(key, newKey());
    await waitFor(() => third.states.at(-1) === "key refused: the server answered HTTP 401");
  });

  it("is managed: settings, console, status and a restart that runs once", async () => {
    const { edge, key } = await svc.createEdge(ctx, "program 3");
    const program = startProgram(key, newKey(), "Shed");
    const { id } = await connected(edge.id);
    const row = async () => (await radiosOf(edge.id))[0]!;
    const known = await waitFor(async () => device.deviceConfigOf(await row()));
    expect(known.config).toMatchObject({
      firmware: "1.19.0",
      complete: true,
      values: {
        name: "Shed",
        "radio.freq": 910.525,
        tx: 22,
        af: 1,
        cad: true,
        gps: false,
        "wifi.ssid": "home",
      },
      // This program does not know them, as older firmware would not.
      fields: { "path.hash.mode": { status: "unsupported" } },
    });
    const status = await waitFor(async () => device.deviceStatusOf(await row()));
    expect(status.values).toMatchObject({ batteryMv: 4123, noiseFloor: -101, packetsRecv: 12 });

    await device.applyDeviceConfig(ctx, id, {
      baseId: known.id,
      base: known.config.values,
      values: { name: "Barn", "radio.bw": "125", gps: true, "tz.offset": "-6", "wifi.pwd": "correct horse" },
      confirm: "Shed",
    });
    const change = await waitFor(async () => {
      const c = device.deviceChangeOf(await row());
      return c && c.status !== "applying" && c;
    });
    expect(change.changes.map((c) => [c.key, c.outcome, c.detail])).toEqual(
      ["name", "tz.offset", "gps", "radio.bw", "wifi.pwd"].map((k) => [k, "applied", undefined]),
    );
    await waitFor(async () => (await row()).selfInfo?.name === "Barn");

    const reply = async (line: string) => {
      const sent = await device.runDeviceCli(ctx, id, line, { confirm: "Shed" });
      if (sent.status !== "sent") throw new Error("not sent");
      return waitFor(async () => {
        const c = await commandRow(sent.commandId);
        return c.completedAt && c;
      });
    };
    expect(await reply("get radio")).toMatchObject({
      status: "succeeded",
      result: { results: [{ ok: true, data: "> 910.525,125,7,5" }] },
    });
    expect(await reply("nonsense")).toMatchObject({ status: "failed" });
    // Its own connection is not Atalaya's to change, and nobody could turn it on again.
    expect((await reply("set atalaya.enabled off")).error).toMatch(/only on the device itself/);
    expect((await reply("poweroff")).error).toMatch(/turn this device on again/);
    expect(program.did.join()).not.toMatch(/ran: (set atalaya|poweroff)/);

    const { id: restart } = await device.restartDevice(ctx, id);
    await waitFor(() => program.did.includes("restart"));
    await waitFor(async () => (await commandRow(restart)).status === "succeeded");
    expect(program.did.filter((s) => s === "restart")).toHaveLength(1);
  });

  it("installs the firmware it found, or says why it could not", async () => {
    const updated = async (name: string, more: Record<string, string>) => {
      const { edge, key } = await svc.createEdge(ctx, name);
      const program = startProgram(key, newKey(), "Shed", "full", { ATALAYA_UPDATE: "v1.20.0", ...more });
      const { id } = await connected(edge.id);
      const notice = async () =>
        device.deviceUpdate(db, (await radiosOf(edge.id))[0]!, (await edgeRow(edge.id)).device);
      await waitFor(async () => (await notice())?.state === "available");
      const { id: command } = await device.updateDevice(ctx, id);
      await waitFor(() => program.did.includes("update"));
      expect((await commandRow(command)).status).toBe("succeeded");
      const after = await waitFor(async () => {
        const n = await notice();
        return n && n.state !== "installing" && n;
      }, 20_000);
      expect(program.did.filter((s) => s === "update")).toHaveLength(1);
      return after;
    };
    expect(
      await Promise.all([
        updated("program 9", {}),
        updated("program 10", { ATALAYA_UPDATE_FAILS: "manifest HTTP 404" }),
      ]),
    ).toMatchObject([
      { state: "updated", firmware: "v1.20.0" },
      { state: "failed", to: "v1.20.0", error: "manifest HTTP 404", retry: true },
    ]);
  });

  it("does only what its owner allows", async () => {
    const { edge, key } = await svc.createEdge(ctx, "program 5");
    const program = startProgram(key, newKey(), "Shed", "read");
    const { id } = await connected(edge.id);
    const row = async () => (await radiosOf(edge.id))[0]!;
    const known = await waitFor(async () => device.deviceConfigOf(await row()));
    await device.applyDeviceConfig(ctx, id, {
      baseId: known.id,
      base: known.config.values,
      values: { cad: false },
    });
    const change = await waitFor(async () => {
      const c = device.deviceChangeOf(await row());
      return c && c.status !== "applying" && c;
    });
    expect(change).toMatchObject({
      status: "failed",
      changes: [{ outcome: "failed", detail: expect.stringContaining("only read it") }],
    });
    const { id: restart } = await device.restartDevice(ctx, id);
    await waitFor(async () => (await commandRow(restart)).status === "failed");
    expect(program.did.filter((s) => s === "restart" || s.startsWith("ran: set"))).toEqual([]);
    // Its MQTT slots are its owner's alone.
    expect(((await edgeRow(edge.id)).device as EdgeDevice).observer).toBeUndefined();

    const closed = await svc.createEdge(ctx, "program 6");
    startProgram(closed.key, newKey(), "Shed", "off");
    const other = await connected(closed.edge.id);
    const why = await waitFor(() => device.lastReadError(db, other.id));
    expect(why).toMatch(/does not let Atalaya manage it/);
    expect((await radiosOf(closed.edge.id))[0]!.deviceConfig).toBeNull();
  });

  const repeaterRow = async (id: string) =>
    (await db.select().from(repeaters).where(eq(repeaters.id, id)))[0]!;
  const nodesOf = (radioId: string) =>
    db.select().from(discoveredNodes).where(eq(discoveredNodes.radioId, radioId));
  const ended = (id: string, ms = 60_000) =>
    waitFor(async () => {
      const c = await commandRow(id);
      return c.completedAt && c;
    }, ms);

  /** What an owner does with a repeater, through the server; and what the edge reported of it. */
  async function manage(radioId: string, publicKey: string, whileAway: (away: boolean) => void) {
    const { repeater } = await reps.addRepeater(ctx, { radioId, publicKey, password: "password" });
    const ready = await waitFor(async () => {
      const r = await repeaterRow(repeater.id);
      return r.status !== "pending" && r.status !== "reading" && r;
    }, 60_000);
    expect(ready.status).toBe("ready");
    const [snap] = await db
      .select()
      .from(configSnapshots)
      .where(eq(configSnapshots.id, ready.currentSnapshotId!));

    const applied = await cfg.applyConfig(ctx, repeater.id, {
      baseSnapshotId: snap!.id,
      values: { name: "Hilltop North", tx: "20" },
      confirm: ready.name,
    });
    if (!applied.ok) throw new Error(JSON.stringify(applied));
    const change = await waitFor(async () => {
      const [c] = await db
        .select()
        .from(configChangeSets)
        .where(eq(configChangeSets.id, applied.changeSetId));
      return c!.status !== "applying" && c!;
    }, 60_000);

    const issue = async (operations: Payload<"cmd.request">["operations"], timeoutMs = 60_000) => {
      const { command } = await svc.requestCommand(ctx, {
        radioId,
        repeaterId: repeater.id,
        targetPublicKey: publicKey,
        kind: "cli",
        operations,
        timeoutMs,
      });
      return ended(command.id);
    };
    const line = await cli.runCli(ctx, repeater.id, "get radio");
    if (line.status !== "sent") throw new Error("not sent");
    await ended(line.commandId);
    await issue([{ kind: "cli", command: "get nothing" }, { kind: "status" }]);
    await issue([
      { kind: "cli", command: "get nothing", optional: true },
      { kind: "login", role: "admin" },
      { kind: "neighbours", pageSize: 20, prefixBytes: 4 },
      { kind: "telemetry" },
    ]);
    whileAway(true);
    await issue([{ kind: "cli", command: "ver" }], 2_000);
    whileAway(false);
    await ended((await reps.rebootRepeater(ctx, repeater.id)).command.id);

    const all = await db
      .select()
      .from(commands)
      .where(eq(commands.repeaterId, repeater.id))
      .orderBy(asc(commands.queuedAt));
    return { repeater: await repeaterRow(repeater.id), snapshot: snap!, change, all };
  }

  /** Readings differ by the moment they are taken: only their form is compared. */
  const form = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.slice(0, 1).map(form)
      : v && typeof v === "object"
        ? Object.fromEntries(
            Object.entries(v).map(([k, x]) => [k, k === "prefix" ? String(x).length : form(x)]),
          )
        : typeof v === "number"
          ? "a number"
          : v;
  function reported(all: Awaited<ReturnType<typeof manage>>["all"]) {
    return all.map((c) => {
      const operations = c.operations as { kind: string; command?: string }[];
      const result = c.result as { results?: Record<string, unknown>[] } | null;
      return {
        kind: c.kind,
        status: c.status,
        error: c.error,
        steps: result?.results?.map(({ durationMs: _, ...r }) => {
          const op = operations[r.index as number]!;
          return {
            step: op.command ?? op.kind,
            ...r,
            data: op.kind === "cli" ? r.data : form(r.data),
          };
        }),
      };
    });
  }

  it("manages a repeater with the same results as an edge on a computer", async () => {
    const seed = `firmware-${process.pid}`;
    const transport = { kind: "simulated" as const, seed, repeaters: 1 };
    const onComputer = async () => {
      const { edge, key } = await svc.createEdge(ctx, "Computer");
      const docker = startDockerEdge(url, key);
      running.push({ stop: () => void docker.stop() });
      const radio = await svc.createRadio(ctx, edge.id, { name: seed, technology: "meshcore", transport });
      await waitFor(async () => (await edgeRow(edge.id)).status === "online");
      await svc.testRadio(ctx, radio.id);
      await waitFor(async () => (await radiosOf(edge.id))[0]!.status === "tested");
      await svc.confirmRadio(ctx, radio.id);
      const node = await waitFor(async () => (await nodesOf(radio.id))[0]);
      return {
        node,
        run: () =>
          manage(radio.id, node.publicKey, (down) =>
            setSimulatedNetwork(transport, node.publicKey, { down, working: down ? [] : [""] }),
          ),
      };
    };
    const onDevice = async (repeater: { publicKey: string; name: string }) => {
      const { edge, key } = await svc.createEdge(ctx, "Device");
      const program = startProgram(key, newKey(), "Shed", "full", {
        ATALAYA_REPEATERS: `${repeater.publicKey}:${repeater.name}`,
      });
      const radio = await connected(edge.id);
      // It reports its contacts by itself.
      const node = await waitFor(async () => (await nodesOf(radio.id))[0]);
      expect(node).toMatchObject({ publicKey: repeater.publicKey, name: repeater.name });
      return {
        program,
        managed: await manage(radio.id, repeater.publicKey, (down) =>
          program.tell(`/${down ? "down" : "up"} ${repeater.publicKey}`),
        ),
      };
    };

    const computer = await onComputer();
    // Two owners could not have the same repeater twice: one after the other.
    const docker = await computer.run();
    await reps.removeRepeater(ctx, docker.repeater.id);
    const { program, managed } = await onDevice({
      publicKey: computer.node.publicKey,
      name: (docker.snapshot.config as { values: { name: string } }).values.name,
    });

    const [expected, got] = [reported(docker.all), reported(managed.all)];
    expect(got).toEqual(expected);
    expect(managed.repeater).toMatchObject({
      route: { kind: "direct", path: "", hashSize: 1 },
      status: docker.repeater.status,
      firmwareVersion: docker.repeater.firmwareVersion,
      board: docker.repeater.board,
    });
    expect(docker.repeater.route).toEqual(managed.repeater.route);
    expect(managed.change.changes).toEqual(docker.change.changes);
    expect(managed.change).toMatchObject({ status: "applied" });
    expect(managed.snapshot.config).toEqual(docker.snapshot.config);
    // Nothing of it reached the phone app, and the password is in no record.
    expect(program.did.filter((s) => s.startsWith("app: "))).toEqual([]);
    expect(JSON.stringify(managed.all)).not.toContain('"password"');
  }, 180_000);

  it("gets a change through although replies are lost, and says what it hears", async () => {
    const { edge, key } = await svc.createEdge(ctx, "Lossy");
    const [publicKey, other] = [newKey(), newKey()];
    const program = startProgram(key, newKey(), "Shed", "full", {
      ATALAYA_REPEATERS: `${publicKey}:Summit`,
    });
    const radio = await connected(edge.id);
    program.tell(`/advert ${other} Far away`);
    const heard = await waitFor(async () => (await nodesOf(radio.id)).find((n) => n.publicKey === other));
    expect(heard).toMatchObject({ name: "Far away" });

    const { command } = await svc.requestCommand(ctx, {
      radioId: radio.id,
      targetPublicKey: publicKey,
      kind: "enrol",
      operations: [{ kind: "enrol" }],
      secret: "password",
    });
    expect((await ended(command.id)).status).toBe("succeeded");
    program.tell("/lose ask set tx");
    const set = await svc.requestCommand(ctx, {
      radioId: radio.id,
      targetPublicKey: publicKey,
      kind: "cli",
      operations: [
        { kind: "cli", command: "set tx 9" },
        { kind: "cli", command: "get tx" },
      ],
    });
    expect(await ended(set.command.id)).toMatchObject({
      status: "succeeded",
      result: { results: [{ data: "OK" }, { data: "> 9" }] },
    });
    expect(program.did.filter((s) => s === "air: ask set tx 9")).toHaveLength(2);
    const { command: discover } = await reps.discoverOnRadio(ctx, radio.id);
    expect((await ended(discover.id)).result).toMatchObject({ results: [{ data: { nodes: 2 } }] });
  });

  it("reaches no other node when its owner turned that off", async () => {
    const { edge, key } = await svc.createEdge(ctx, "No nodes");
    const publicKey = newKey();
    const program = startProgram(key, newKey(), "Shed", "full", {
      ATALAYA_REPEATERS: `${publicKey}:Summit`,
      ATALAYA_NODES: "off",
    });
    const radio = await connected(edge.id);
    await waitFor(async () => device.deviceStatusOf((await radiosOf(edge.id))[0]!));
    const { command } = await reps.discoverOnRadio(ctx, radio.id);
    expect((await ended(command.id)).error).toMatch(/owner has turned that off/);
    expect(await nodesOf(radio.id)).toEqual([]);
    expect(program.did.filter((s) => s.startsWith("air: "))).toEqual([]);
  });

  it("takes MQTT brokers into its free slots, and lets go of them", async () => {
    const { edge, key } = await svc.createEdge(ctx, "program 4");
    const program = startProgram(key, newKey());
    const { id } = await connected(edge.id);
    const broker = await brokers.createBroker(ctx, {
      name: "Club",
      url: "wss://mqtt.example.org:443/mqtt",
      auth: "password",
      username: "observer",
      password: "broker-pass",
    });
    await brokers.setRadioObserver(ctx, id, { region: "aus", brokerIds: [broker.id] });
    const slots = () => program.did.filter((s) => s.startsWith("slots:")).at(-1);
    await waitFor(() => slots()?.includes("mqtt.example.org"));
    // The owner's own slot is left alone.
    expect(slots()).toMatch(
      /^slots: 1=analyzer-us,\S+ 2=custom,wss:\/\/mqtt\.example\.org(:443)?\/mqtt,AUS$/,
    );
    await waitFor(async () => (await radiosOf(edge.id))[0]!.observerStatus[0]?.brokerId === broker.id);
    await brokers.setRadioObserver(ctx, id, { region: null, brokerIds: [] });
    await waitFor(() => !slots()!.includes("mqtt.example.org"));
    expect(slots()).toMatch(/^slots: 1=analyzer-us,\S+$/);

    // Known services become the firmware's own presets, which bring the certificates they need. One
    // the owner set up already is left as it is.
    let chosen: string[] = [];
    for (const service of ["comchan", "waev", "marwoj", "ctmesh", "analyzer-us"])
      chosen = (
        await brokers.setRadioObserverWithService(ctx, id, { region: "AUS", brokerIds: chosen, service })
      ).brokerIds;
    await waitFor(async () => (await radiosOf(edge.id))[0]!.observerStatus.length === 5);
    const filled = slots()!;
    for (const s of [
      "1=analyzer-us,",
      "=comchan,",
      "=waev,",
      "=custom,mqtts://mqtt.marwoj.net:8883",
      "=custom,mqtt://mqtt.ctmesh.org:1883",
    ])
      expect(filled).toContain(s);
    expect(filled.match(/analyzer-us/g)).toHaveLength(1);
  });
});

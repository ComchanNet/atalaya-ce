// Installing firmware on a radio over USB, and updates of a radio on Wi-Fi, against real Postgres and
// Redis with an edge that does what the test says.
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { auditEvents, commands, createDatabase, radios, users, type Database } from "@atalaya/db";
import { runMigrations } from "@atalaya/db/migrate";
import { startTestDatabase } from "@atalaya/db/testing";
import { sampleDfuPackage, sampleEsp32App } from "@atalaya/driver-core/firmware-samples";
import {
  EDGE_REVISION,
  EDGE_WS_PATH,
  encode,
  FLASH_EDGE_REVISION,
  PROTOCOL_VERSION,
  type Message,
  type MessageType,
  type Payload,
  type RadioInfo,
  type TransportConfig,
} from "@atalaya/protocol";
import { and, eq } from "drizzle-orm";
import { Redis } from "ioredis";
import pino from "pino";
import { GenericContainer, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { firmwareReleases, releasesKey } from "@/server/firmware/releases";
import { firmwareBytes } from "@/server/firmware/store";
import { createGateway, type Gateway } from "@/server/gateway/gateway";
import { edgeOfKey } from "@/server/gateway/keys";
import { sealKeyFrom } from "@/server/secrets";
import * as svc from "@/server/services/edges";
import * as fw from "@/server/services/firmware";
import * as device from "@/server/services/radio-device";

let pg: StartedPostgreSqlContainer;
let redisC: StartedTestContainer;
let db: Database;
let redis: Redis;
let sub: Redis;
let gateway: Gateway;
let server: Server;
let url: string;
let ctx: svc.Ctx;
let stranger: svc.Ctx;
const open: WebSocket[] = [];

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
  const [userId, otherId] = [randomUUID(), randomUUID()];
  await db.insert(users).values([
    { id: userId, name: "Operator", email: "op@example.com", username: "op" },
    { id: otherId, name: "Other", email: "other@example.com", username: "other" },
  ]);
  ctx = { db, redis, userId, sealKey };
  stranger = { ...ctx, userId: otherId };
  gateway = createGateway({ db, redis, subscriber: sub, logger: pino({ level: "silent" }), sealKey });
  server = createServer((_req, res) => res.writeHead(404).end());
  server.on("upgrade", (req, socket, head) => void gateway.handleUpgrade(req, socket, head));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}${EDGE_WS_PATH}`;
});

afterAll(async () => {
  for (const ws of open) ws.close();
  await gateway?.close();
  server?.close();
  sub?.disconnect();
  await db?.$client.end();
  redis?.disconnect();
  await Promise.all([pg?.stop(), redisC?.stop()]);
});

async function waitFor<T>(fn: () => Promise<T | undefined | null | false> | T | undefined | false) {
  const end = Date.now() + 5_000;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
}

const publicKey = () => randomUUID().replaceAll("-", "").repeat(2);
const usb: TransportConfig = { kind: "usb", path: "/dev/ttyACM0" };

/** A radio of the user's, on an edge that is connected unless `revision` is null. */
async function site(
  transport: TransportConfig = usb,
  { revision = EDGE_REVISION, info = {} }: { revision?: number | null; info?: Partial<RadioInfo> } = {},
) {
  const { edge, key } = await svc.createEdge(ctx, "Desk");
  const self: RadioInfo = {
    publicKey: publicKey(),
    name: "Desk",
    firmware: "v1.18.0-abc",
    model: "Heltec V4",
    ...info,
  };
  const [radio] = await db
    .insert(radios)
    .values({
      ownerId: ctx.userId,
      edgeId: edge.id,
      name: "Desk radio",
      technology: "meshcore",
      transport: transport.kind,
      transportConfig: transport,
      status: "active",
      linkStatus: "connected",
      selfPublicKey: self.publicKey,
      selfInfo: self,
    })
    .returning();
  const got: Message[] = [];
  const send = <T extends MessageType>(type: T, payload: Payload<T>) => ws.send(encode(type, payload));
  let ws!: WebSocket;
  if (revision !== null) {
    ws = new WebSocket(url, { headers: { authorization: `Bearer ${key}` } });
    open.push(ws);
    ws.on("message", (d) => got.push(JSON.parse(String(d)) as Message));
    await new Promise<void>((r) => ws.on("open", () => r()));
    send("hello", {
      protocolVersion: PROTOCOL_VERSION,
      agentVersion: "test",
      edgeRevision: revision,
      technologies: ["meshcore"],
      serialPorts: [],
      radioSetVersion: 0,
    });
    await waitFor(() => got.some((m) => m.type === "welcome"));
  }
  /** The command it was sent to change the radio's firmware; it is asked for more once it connects. */
  const request = () =>
    waitFor(() =>
      got
        .filter((m) => m.type === "cmd.request")
        .map((m) => m.payload as Payload<"cmd.request">)
        .findLast((r) => r.operations.some((o) => o.kind === "flash" || o.kind === "update")),
    );
  const row = async () => (await db.select().from(radios).where(eq(radios.id, radio!.id)))[0]!;
  return { edge, key, radioId: radio!.id, self, send, got, request, row };
}

const esp32 = sampleEsp32App();
const upload = (radioId: string, name = "heltec_v4_companion_radio_usb-v1.19.0-a292187.bin", c = ctx) =>
  fw.prepareUpload(c, radioId, name, esp32);

describe("a file its owner uploads", () => {
  it("is checked, kept for that radio's edge alone, and installed when confirmed", async () => {
    const [s, other] = [await site(), await site()];
    const file = await upload(s.radioId);
    expect(file).toMatchObject({ role: "usb", version: "v1.19.0", board: "heltec_v4", chip: "ESP32-S3" });
    expect((await firmwareBytes(redis, [s.radioId], file.sha256))!.equals(esp32)).toBe(true);
    expect(await firmwareBytes(redis, [other.radioId], file.sha256)).toBeNull();

    const install = { sha256: file.sha256, boardConfirmed: true };
    await expect(fw.installFirmware(ctx, s.radioId, { ...install, boardConfirmed: false })).rejects.toThrow(
      /Confirm/,
    );
    await expect(fw.installFirmware(ctx, other.radioId, install)).rejects.toThrow(/no longer kept/);
    await expect(fw.installFirmware(stranger, s.radioId, install)).rejects.toThrow(/not found/i);

    await fw.installFirmware(ctx, s.radioId, install);
    const req = await s.request();
    expect(req.operations).toEqual([
      {
        kind: "flash",
        file: { sha256: file.sha256, size: esp32.length, name: file.name },
        from: "v1.18.0-abc",
        to: "v1.19.0",
      },
    ]);
    await expect(fw.installFirmware(ctx, s.radioId, install)).rejects.toThrow(/being installed/);
    await expect(upload(s.radioId)).rejects.toThrow(/being installed/);

    const { commandId } = req;
    s.send("cmd.ack", { commandId, queuePosition: 0 });
    for (const percent of [10, 55])
      s.send("cmd.progress", {
        commandId,
        result: { index: 0, ok: true, data: { phase: "writing", percent }, durationMs: 5 },
      });
    await waitFor(async () => {
      const n = await fw.lastInstall(db, s.radioId);
      return n?.state === "installing" && n.percent === 55;
    });
    s.send("cmd.result", {
      commandId,
      status: "succeeded",
      results: [{ index: 0, ok: true, data: { phase: "done", firmware: "v1.19.0-a292187" }, durationMs: 9 }],
    });
    await waitFor(async () => (await fw.lastInstall(db, s.radioId))?.state === "installed");
    expect(await fw.lastInstall(db, s.radioId)).toMatchObject({ firmware: "v1.19.0-a292187", address: null });
    expect(await fw.lastBoard(db, s.radioId)).toBe("heltec_v4");
    expect((await s.row()).transport).toBe("usb");
    const [event] = await db
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.resourceId, s.radioId), eq(auditEvents.action, "radio.firmware_install")));
    expect(event!.details).toMatchObject({ file: file.name, source: "upload", to: "v1.19.0" });
  });

  it("is refused when it is no firmware, or none Atalaya can talk to", async () => {
    const s = await site();
    await expect(fw.prepareUpload(ctx, s.radioId, "a.bin", Buffer.from("hello"))).rejects.toThrow();
    await expect(upload(s.radioId, "heltec_v4_repeater-v1.19.0-a292187.bin")).rejects.toThrow(/lost/);
    await expect(upload(s.radioId, undefined, stranger)).rejects.toThrow(/not found/i);
    expect(await fw.prepareUpload(ctx, s.radioId, "../../my own.zip", sampleDfuPackage())).toMatchObject({
      name: "my own.zip",
      role: "unknown",
      chip: "nRF52",
    });
  });

  it("needs a radio on USB, and an edge that is there and new enough", async () => {
    const [offline, old, tcp] = [
      await site(usb, { revision: null }),
      await site(usb, { revision: FLASH_EDGE_REVISION - 1 }),
      await site({ kind: "tcp", host: "10.0.0.9", port: 5000 }),
    ];
    await expect(upload(offline.radioId)).rejects.toThrow(/too old|offline/);
    await expect(upload(old.radioId)).rejects.toThrow(/too old/);
    await expect(upload(tcp.radioId)).rejects.toThrow(/over USB/);
  });

  it("works on a radio that does not answer", async () => {
    const s = await site();
    await db
      .update(radios)
      .set({ linkStatus: "error", linkError: "No answer." })
      .where(eq(radios.id, s.radioId));
    const file = await upload(s.radioId);
    await fw.installFirmware(ctx, s.radioId, { sha256: file.sha256, boardConfirmed: true });
    expect((await s.request()).operations[0]).toMatchObject({ kind: "flash" });
  });
});

describe("observer firmware", () => {
  it("takes the Wi-Fi password to the edge only, and moves the radio to its new address", async () => {
    const s = await site();
    const file = await upload(s.radioId, "heltec_v4_companion_observer_mqtt-v1.19.0.20-dev-5acfdd7.bin");
    expect(file.role).toBe("observer");
    const install = { sha256: file.sha256, boardConfirmed: true };
    await expect(fw.installFirmware(ctx, s.radioId, install)).rejects.toThrow(/Wi-Fi/);
    await expect(
      fw.installFirmware(ctx, s.radioId, { ...install, wifi: { ssid: "Café", password: "" } }),
    ).rejects.toThrow(/up to 32/);
    const wifi = { ssid: "My net", password: "do-not-store" };
    const command = await fw.installFirmware(ctx, s.radioId, { ...install, wifi });
    const req = await s.request();
    expect(req.operations[0]).toMatchObject({ wifi });
    const stored = JSON.stringify([
      await db.select().from(commands).where(eq(commands.id, command.id)),
      await db.select().from(auditEvents).where(eq(auditEvents.resourceId, s.radioId)),
    ]);
    expect(stored).toContain("My net");
    expect(stored).not.toContain(wifi.password);

    s.send("cmd.result", {
      commandId: req.commandId,
      status: "succeeded",
      results: [
        {
          index: 0,
          ok: true,
          data: { phase: "done", address: { host: "10.0.0.7", port: 5000 } },
          durationMs: 9,
        },
      ],
    });
    await waitFor(async () => (await s.row()).transport === "tcp");
    expect((await s.row()).transportConfig).toEqual({ kind: "tcp", host: "10.0.0.7", port: 5000 });
    // The edge gets the new address right away.
    await waitFor(() =>
      s.got.some(
        (m) =>
          m.type === "radio.sync" &&
          (m.payload as Payload<"radio.sync">).radios.some((r) => r.transport.kind === "tcp"),
      ),
    );
  });

  it("updates itself over Wi-Fi when its edge says that it can", async () => {
    const info = { firmware: "v1.19.0.1", cli: true };
    const s = await site({ kind: "tcp", host: "10.0.0.7", port: 5000 }, { info });
    expect(await device.deviceUpdate(db, await s.row(), null)).toBeNull();
    await expect(device.updateDevice(ctx, s.radioId)).rejects.toThrow(/cannot be updated/);
    const report = (update: RadioInfo["update"], firmware = info.firmware) =>
      s.send("radio.status", {
        radioId: s.radioId,
        state: "connected",
        info: { ...s.self, firmware, ...(update ? { update } : {}) },
      });
    report({ version: "v1.19.0.2", checkedAt: Date.now() });
    await waitFor(async () => (await device.deviceUpdate(db, await s.row(), null))?.state === "available");

    await device.updateDevice(ctx, s.radioId);
    const req = await s.request();
    expect(req.operations).toEqual([{ kind: "update", from: "v1.19.0.1", to: "v1.19.0.2" }]);
    s.send("cmd.result", {
      commandId: req.commandId,
      status: "succeeded",
      results: [{ index: 0, ok: true, data: "Updating to v1.19.0.2", durationMs: 5 }],
    });
    await waitFor(async () => (await device.deviceUpdate(db, await s.row(), null))?.state === "installing");
    // Back, and not asked again yet.
    report(undefined, "v1.19.0.2");
    await waitFor(async () => (await device.deviceUpdate(db, await s.row(), null))?.state === "updated");
  });
});

describe("a published release", () => {
  const name = "heltec_v4_companion_radio_usb-v1.19.0-a292187";
  const at = "https://github.com/meshcore-dev/MeshCore/releases";
  const answer = async () => {
    const { createHash } = await import("node:crypto");
    const digest = `sha256:${createHash("sha256").update(esp32).digest("hex")}`;
    return [
      {
        tag_name: "companion-v1.19.0",
        published_at: "2026-12-03T10:00:00Z",
        html_url: `${at}/tag/companion-v1.19.0`,
        assets: [".bin", "-merged.bin"].map((end) => ({
          name: name + end,
          size: esp32.length,
          digest,
          browser_download_url: `${at}/download/companion-v1.19.0/${name}${end}`,
        })),
      },
    ];
  };

  it("is listed once an hour, kept while GitHub is away, downloaded and installed", async () => {
    const asked: string[] = [];
    let up = true;
    const get = (async (input: string | URL | Request) => {
      asked.push(String(input));
      if (!up) return new Response("", { status: 503 });
      return String(input).startsWith("https://api.github.com/repos/meshcore-dev/")
        ? Response.json(await answer())
        : new Response(new Uint8Array(esp32));
    }) as typeof fetch;
    up = false;
    await expect(firmwareReleases(redis, "official", get)).rejects.toThrow(/could not reach GitHub/);
    up = true;
    const { releases } = await firmwareReleases(redis, "official", get);
    await firmwareReleases(redis, "official", get);
    expect(asked).toHaveLength(2);
    expect(releases[0]).toMatchObject({ version: "v1.19.0", files: [{ board: "heltec_v4" }] });

    const s = await site();
    expect(await fw.newerOfficial(redis, s.self)).toBe("v1.19.0");
    expect(await fw.newerOfficial(redis, { ...s.self, firmware: "v1.19.0-a292187" })).toBeNull();
    expect(await fw.newerOfficial(redis, { ...s.self, firmware: "v1.18.0.7" })).toBeNull();

    const { sha256 } = releases[0]!.files[0]!;
    await expect(
      fw.prepareRelease(ctx, s.radioId, { source: "official", sha256: "0".repeat(64) }, get),
    ).rejects.toThrow(/no longer published/);
    const file = await fw.prepareRelease(ctx, s.radioId, { source: "official", sha256 }, get);
    expect(file).toMatchObject({ role: "usb", stage: "release", version: "v1.19.0" });
    expect(asked.at(-1)).toBe(`${at}/download/companion-v1.19.0/${name}.bin`);
    await fw.installFirmware(ctx, s.radioId, { sha256, boardConfirmed: true });
    expect((await s.request()).operations[0]).toMatchObject({ kind: "flash", to: "v1.19.0" });

    const kept = JSON.parse((await redis.get(releasesKey("official")))!) as { fetchedAt: number };
    await redis.set(releasesKey("official"), JSON.stringify({ ...kept, fetchedAt: 0 }));
    up = false;
    expect((await firmwareReleases(redis, "official", get)).releases).toHaveLength(1);
  });
});

describe("the key an edge fetches a file with", () => {
  it("names its edge until it is revoked", async () => {
    const { edge, key } = await svc.createEdge(ctx, "Keyed");
    expect((await edgeOfKey(db, `Bearer ${key}`))?.id).toBe(edge.id);
    for (const header of [null, "", key, `Bearer ${key.slice(0, -1)}x`, "Bearer nonsense"])
      expect(await edgeOfKey(db, header)).toBeNull();
    await svc.revokeEdge(ctx, edge.id);
    expect(await edgeOfKey(db, `Bearer ${key}`)).toBeNull();
  });
});

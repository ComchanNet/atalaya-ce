// Setting up a device in the browser: the server's part, against real Postgres and Redis.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { auditEvents, createDatabase, edges, radios, users, type Database } from "@atalaya/db";
import { runMigrations } from "@atalaya/db/migrate";
import { startTestDatabase } from "@atalaya/db/testing";
import { eq } from "drizzle-orm";
import { Redis } from "ioredis";
import { GenericContainer, type StartedTestContainer } from "testcontainers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/firmware/edge/[sha256]/route";
import { edgeOfKey } from "@/server/gateway/keys";
import { sealKeyFrom } from "@/server/secrets";
import * as brokers from "@/server/services/brokers";
import { onDeviceHello } from "@/server/services/device-radio";
import {
  keyForDevice,
  observerChoices,
  offeredFirmware,
  reusableEdges,
  setupState,
} from "@/server/services/device-setup";
import * as svc from "@/server/services/edges";
import { heltecV4 } from "./simulated-device";

const session = vi.hoisted(() => ({ user: null as { id: string; mustChangePassword: boolean } | null }));
vi.mock("@/server/auth/session", () => ({
  getSession: async () => (session.user ? { user: session.user } : null),
}));
vi.mock("@/server/redis", () => ({ redis: () => redis }));

let redisC: StartedTestContainer;
let redis: Redis;
let pg: StartedPostgreSqlContainer;
let db: Database;
let ctx: svc.Ctx;
let stranger: svc.Ctx;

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
  const sealKey = sealKeyFrom("integration-test-secret-integration-test-secret");
  const [userId, otherId] = [randomUUID(), randomUUID()];
  await db.insert(users).values([
    { id: userId, name: "Operator", email: "op@example.com", username: "op" },
    { id: otherId, name: "Other", email: "other@example.com", username: "other" },
  ]);
  ctx = { db, redis, userId, sealKey };
  stranger = { ...ctx, userId: otherId };
}, 120_000);
afterAll(async () => {
  await db?.$client.end();
  redis?.disconnect();
  await Promise.all([pg?.stop(), redisC?.stop()]);
});
beforeEach(() => redis.flushall());

const REPO = "https://github.com/ComchanNet/MeshCore/releases";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const build = (board: string, version: string, digests = { app: "a".repeat(64), merged: "b".repeat(64) }) => {
  const tag = `atalaya-v${version}`;
  const name = `${board}_companion_observer_mqtt-v${version}-atalaya-2dee485`;
  const asset = (file: string, digest: string) => ({
    name: file,
    size: 1000,
    digest: `sha256:${digest}`,
    browser_download_url: `${REPO}/download/${tag}/${file}`,
  });
  return {
    tag_name: tag,
    published_at: "2027-01-01T00:00:00Z",
    html_url: `${REPO}/tag/${tag}`,
    assets: [asset(`${name}.bin`, digests.app), asset(`${name}-merged.bin`, digests.merged)],
  };
};
const github = (releases: unknown[]) => (async () => Response.json(releases)) as typeof fetch;

describe("the firmware on offer", () => {
  it("is the newest release that has the board's files", async () => {
    const offered = await offeredFirmware(
      redis,
      github([
        build("other_board", "1.20.0.1"),
        build("heltec_v4", "1.19.0.1"),
        build("heltec_v4", "1.19.0.2"),
      ]),
    );
    expect(offered).toEqual([
      {
        board: expect.objectContaining({ id: "heltec-v4" }),
        version: "v1.19.0.2-atalaya",
        page: `${REPO}/tag/atalaya-v1.19.0.2`,
        app: { sha256: "a".repeat(64), size: 1000 },
        merged: { sha256: "b".repeat(64), size: 1000 },
      },
    ]);
  });

  it("is none when nothing is published, and says when GitHub does not answer", async () => {
    expect(await offeredFirmware(redis, github([]))).toEqual([]);
    await redis.flushall();
    const down = (async () => new Response(null, { status: 500 })) as typeof fetch;
    await expect(offeredFirmware(redis, down)).rejects.toThrow("could not reach GitHub");
  });
});

describe("the firmware file", () => {
  const files = { app: "the program", merged: "the whole flash" };
  const asked: string[] = [];
  const ask = (sha256: string) =>
    GET(new Request("http://atalaya.test/"), { params: Promise.resolve({ sha256 }) });

  beforeEach(() => {
    asked.length = 0;
    session.user = { id: "u1", mustChangePassword: false };
    vi.stubGlobal("fetch", async (url: string) => {
      asked.push(url);
      return url.startsWith("https://api.github.com/")
        ? Response.json([build("heltec_v4", "1.19.0.2", { app: sha(files.app), merged: sha(files.merged) })])
        : new Response(url.endsWith("-merged.bin") ? files.merged : files.app);
    });
  });
  afterEach(() => void vi.unstubAllGlobals());

  it("is sent to whoever is signed in, and fetched from GitHub once", async () => {
    for (const file of [files.merged, files.merged, files.app]) {
      const res = await ask(sha(file));
      expect(res.status).toBe(200);
      expect(Object.fromEntries(res.headers)).toMatchObject({
        "content-type": "application/octet-stream",
        "content-length": String(file.length),
        "cache-control": "no-store",
      });
      expect(await res.text()).toBe(file);
    }
    expect(asked).toHaveLength(3); // the list, and each file
  });

  it("is sent to nobody else", async () => {
    session.user = null;
    expect((await ask(sha(files.app))).status).toBe(401);
    session.user = { id: "u1", mustChangePassword: true };
    expect((await ask(sha(files.app))).status).toBe(401);
    expect(asked).toEqual([]);
  });

  it("is one of those on offer, and no other", async () => {
    for (const other of ["c".repeat(64), "../secret", ""]) expect((await ask(other)).status).toBe(404);
    expect(asked.filter((url) => !url.startsWith("https://api.github.com/"))).toEqual([]);
  });

  it("is not sent without end", async () => {
    let res = await ask(sha(files.app));
    for (let i = 0; i < 30 && res.ok; i++) res = await ask(sha(files.app));
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("says so when GitHub does not give it", async () => {
    vi.stubGlobal("fetch", async () => new Response(null, { status: 500 }));
    const res = await ask(sha(files.app));
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: expect.stringContaining("could not reach GitHub") });
  });
});

const publicKey = () => randomBytes(32).toString("hex");
const about = { board: "heltec-v4", version: "v1.19.0.2-atalaya", erased: true };
const auditOf = async (edgeId: string) =>
  (await db.select().from(auditEvents).where(eq(auditEvents.resourceId, edgeId)).orderBy(auditEvents.id)).map(
    (e) => ({ action: e.action, details: e.details }),
  );
/** An edge whose device has connected once. */
async function deviceEdge(name: string, key = publicKey(), c = ctx) {
  const { edge } = await svc.createEdge(c, name);
  const device = heltecV4(key);
  await db.update(edges).set({ device, lastSeenAt: new Date() }).where(eq(edges.id, edge.id));
  await onDeviceHello(db, { ...edge, device }, device);
  return edge;
}

describe("the edge a device becomes", () => {
  it("is a new one, or one that runs on a device or never ran", async () => {
    const c = { ...ctx };
    const fresh = (await svc.createEdge(c, "Never ran")).edge;
    const roof = await deviceEdge("Roof");
    const computer = (await svc.createEdge(c, "Desk Pi")).edge;
    await db.update(edges).set({ lastSeenAt: new Date() }).where(eq(edges.id, computer.id));
    const prepared = (await svc.createEdge(c, "Prepared Pi")).edge;
    await svc.createRadio(c, prepared.id, {
      name: "USB radio",
      technology: "meshcore",
      transport: { kind: "usb", path: "/dev/ttyACM0" },
    });
    const revoked = (await svc.createEdge(c, "Gone")).edge;
    await svc.revokeEdge(c, revoked.id);

    const offered = await reusableEdges(c);
    expect(offered).toEqual(
      expect.arrayContaining([
        { id: fresh.id, name: "Never ran", hasRadio: false },
        { id: roof.id, name: "Roof", hasRadio: true },
      ]),
    );
    const ids = offered.map((e) => e.id);
    for (const other of [computer, prepared, revoked]) {
      expect(ids).not.toContain(other.id);
      await expect(keyForDevice(c, { edgeId: other.id }, about)).rejects.toThrow(/cannot be used/);
    }
    await expect(keyForDevice(stranger, { edgeId: roof.id }, about)).rejects.toThrow(/cannot be used/);
    expect((await auditOf(computer.id)).length).toBe(0);
  });

  it("gets a key, which is in no audit entry", async () => {
    const made = await keyForDevice(ctx, { name: "Ridge", id: randomUUID() }, about);
    expect(made.created).toBe(true);
    expect((await edgeOfKey(db, `Bearer ${made.key}`))?.id).toBe(made.edgeId);
    const again = await keyForDevice(ctx, { edgeId: made.edgeId }, { ...about, erased: false });
    expect(again).toMatchObject({ edgeId: made.edgeId, created: false });
    expect(await edgeOfKey(db, `Bearer ${made.key}`)).toBeFalsy();
    const entries = await auditOf(made.edgeId);
    expect(entries.map((e) => e.action)).toEqual([
      "edge.created",
      "edge.device_setup",
      "edge.key_rotated",
      "edge.device_setup",
    ]);
    expect(entries[1]!.details).toEqual(about);
    for (const { key } of [made, again]) {
      expect(JSON.stringify(entries)).not.toContain(key);
      expect(JSON.stringify(entries)).not.toContain(key.slice(-43));
    }
  });
});

describe("a new edge that is asked for again, as its answer was lost", () => {
  it("is the same one, with another key", async () => {
    const to = { name: "Lost answer", id: randomUUID() };
    const lost = await keyForDevice(ctx, to, about);
    const again = await keyForDevice(ctx, to, about);
    expect(lost).toMatchObject({ edgeId: to.id, created: true });
    expect(again).toMatchObject({ edgeId: to.id, created: false });
    expect(await db.select().from(edges).where(eq(edges.name, to.name))).toHaveLength(1);
    expect(await edgeOfKey(db, `Bearer ${lost.key}`)).toBeFalsy();
    expect((await edgeOfKey(db, `Bearer ${again.key}`))?.id).toBe(to.id);
  });

  it("is not someone else's, nor one that is in use", async () => {
    const theirs = await keyForDevice(stranger, { name: "Theirs", id: randomUUID() }, about);
    await expect(keyForDevice(ctx, { name: "Mine", id: theirs.edgeId }, about)).rejects.toThrow();
    expect((await edgeOfKey(db, `Bearer ${theirs.key}`))?.id).toBe(theirs.edgeId);
    const { edge: computer } = await svc.createEdge(ctx, "Busy Pi");
    await db.update(edges).set({ lastSeenAt: new Date() }).where(eq(edges.id, computer.id));
    await expect(keyForDevice(ctx, { name: "Mine", id: computer.id }, about)).rejects.toThrow(
      /cannot be used/,
    );
    expect(await db.select().from(edges).where(eq(edges.name, "Mine"))).toEqual([]);
  });
});

describe("a device that was set up", () => {
  it("has its radio, or says what is in the way", async () => {
    const { edge: waiting } = await svc.createEdge(ctx, "Waiting");
    expect(await setupState(ctx, waiting.id)).toEqual({ online: false, radio: null });

    const key = publicKey();
    const first = await deviceEdge("First", key);
    expect((await setupState(ctx, first.id)).radio).toMatchObject({ state: "attached" });
    const second = await deviceEdge("Second", key);
    expect((await setupState(ctx, second.id)).radio).toMatchObject({
      state: "elsewhere",
      edgeId: first.id,
      edgeName: "First",
    });
    // Erased since: it made itself another key.
    await db
      .update(edges)
      .set({ device: heltecV4(publicKey()) })
      .where(eq(edges.id, first.id));
    expect((await setupState(ctx, first.id)).radio).toMatchObject({ state: "changed" });
    await expect(setupState(stranger, first.id)).rejects.toThrow(/not found/i);
  });

  it("gets a radio back that its owner had removed", async () => {
    const edge = await deviceEdge("Back again");
    const [radio] = await db.select().from(radios).where(eq(radios.edgeId, edge.id));
    await svc.removeRadio(ctx, radio!.id);
    expect((await setupState(ctx, edge.id)).radio).toMatchObject({ state: "attached" });
  });
});

describe("its observer", () => {
  const mine = async () => (await brokers.listBrokers(ctx)).map((b) => b.name);

  it("publishes to several known services at once, or to none of them", async () => {
    const edge = await deviceEdge("Observer");
    const radio = (await setupState(ctx, edge.id)).radio as { radioId: string };
    expect((await observerChoices(ctx)).services.map((s) => s.name)).toContain("waev");
    const set = (region: string, services: string[]) =>
      brokers.setRadioObserverWithServices(ctx, radio.radioId, { region, brokerIds: [], services });
    await expect(set("TEST", ["comchan", "meshmapper"])).rejects.toThrow(/region TEST/);
    await expect(set("AUS", ["comchan", "no such service"])).rejects.toThrow(/not known/);
    expect(await mine()).toEqual([]);

    const done = await set("AUS", ["comchan", "meshmapper"]);
    expect(done.added.map((b) => b.name)).toEqual(["comchan", "meshmapper"]);
    expect(done.brokerIds).toHaveLength(2);
    expect((await set("AUS", ["comchan"])).added).toEqual([]);
    const choices = await observerChoices(ctx);
    expect(choices.brokers.map((b) => b.name).sort()).toEqual(["comchan", "meshmapper"]);
    expect(choices.services.map((s) => s.name)).not.toContain("comchan");
  });
});

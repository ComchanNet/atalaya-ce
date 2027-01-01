// Setting up a device in the browser: the server's part, against real Redis.
import { createHash } from "node:crypto";
import { Redis } from "ioredis";
import { GenericContainer, type StartedTestContainer } from "testcontainers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/firmware/edge/[sha256]/route";
import { offeredFirmware } from "@/server/services/device-setup";

const session = vi.hoisted(() => ({ user: null as { id: string; mustChangePassword: boolean } | null }));
vi.mock("@/server/auth/session", () => ({
  getSession: async () => (session.user ? { user: session.user } : null),
}));
vi.mock("@/server/redis", () => ({ redis: () => redis }));

let redisC: StartedTestContainer;
let redis: Redis;

beforeAll(async () => {
  redisC = await new GenericContainer("redis:7-alpine").withExposedPorts(6379).start();
  redis = new Redis(`redis://${redisC.getHost()}:${redisC.getMappedPort(6379)}`);
}, 120_000);
afterAll(async () => {
  redis?.disconnect();
  await redisC?.stop();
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

// Setting up a device in the browser: the server's part, against real Redis.
import { Redis } from "ioredis";
import { GenericContainer, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { offeredFirmware } from "@/server/services/device-setup";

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
const build = (board: string, version: string) => {
  const tag = `atalaya-v${version}`;
  const name = `${board}_companion_observer_mqtt-v${version}-atalaya-2dee485`;
  const asset = (file: string, digit: string) => ({
    name: file,
    size: 1000,
    digest: `sha256:${digit.repeat(64)}`,
    browser_download_url: `${REPO}/download/${tag}/${file}`,
  });
  return {
    tag_name: tag,
    published_at: "2027-01-01T00:00:00Z",
    html_url: `${REPO}/tag/${tag}`,
    assets: [asset(`${name}.bin`, "a"), asset(`${name}-merged.bin`, "b")],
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

import { Redis } from "ioredis";
import { GenericContainer, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { limit, rateKey, TooManyRequestsError } from "@/server/rate-limit";

let c: StartedTestContainer;
let redis: Redis;
beforeAll(async () => {
  c = await new GenericContainer("redis:7-alpine").withExposedPorts(6379).start();
  redis = new Redis(`redis://${c.getHost()}:${c.getMappedPort(6379)}`);
});
afterAll(async () => {
  redis?.disconnect();
  await c?.stop();
});

describe("rate limits", () => {
  it("allows the limit within a window, refuses the next with a retry time, per user", async () => {
    const rule = { limit: 3, windowS: 60, message: "slow down" };
    for (let i = 0; i < 3; i++) await limit(redis, "export", "u1", rule);
    const err = await limit(redis, "export", "u1", rule).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TooManyRequestsError);
    expect(err).toMatchObject({ message: "slow down" });
    expect((err as TooManyRequestsError).retryAfterS).toBeGreaterThan(0);
    await limit(redis, "export", "u2", rule); // someone else is not affected
    // The window never extends itself: it ends and the count starts again.
    expect(await redis.ttl(rateKey("export", "u1"))).toBeLessThanOrEqual(60);
    await redis.pexpire(rateKey("export", "u1"), 1);
    await vi.waitFor(async () => expect(await redis.exists(rateKey("export", "u1"))).toBe(0));
    await limit(redis, "export", "u1", rule);
  });
});

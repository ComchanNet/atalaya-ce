import type { Redis } from "ioredis";
import { ConflictError } from "../dal/errors";

/**
 * A repeater asked by hand (a settings re-read, a telemetry reading) is not asked the same again
 * for a minute. Each step already tries again after no reply, so asking again sooner only adds
 * traffic on the mesh. Shared by everyone who can reach the repeater.
 */
export const MANUAL_COOLDOWN_MS = 60_000;

export type ManualRequest = "config.read" | "telemetry" | "neighbours";

/** How long each request waits. A neighbor table takes several packets of airtime to read. */
export const COOLDOWN_MS: Record<ManualRequest, number> = {
  "config.read": MANUAL_COOLDOWN_MS,
  telemetry: MANUAL_COOLDOWN_MS,
  neighbours: 10 * 60_000,
};

const cooldownKey = (request: ManualRequest, repeaterId: string) =>
  `atalaya:cooldown:${request}:${repeaterId}`;

/** Starts the cooldown, or refuses while one is running. */
export async function startCooldown(redis: Redis, request: ManualRequest, repeaterId: string) {
  const key = cooldownKey(request, repeaterId);
  const ms = COOLDOWN_MS[request];
  if (await redis.set(key, "1", "PX", ms, "NX")) return;
  const left = Math.max(1, Math.ceil((await redis.pttl(key)) / 1000));
  const wait = left > 90 ? `${Math.ceil(left / 60)} minutes` : `${left} second${left === 1 ? "" : "s"}`;
  const since = ms > 60_000 ? `${Math.round(ms / 60_000)} minutes` : "a minute";
  throw new ConflictError(`This repeater was asked less than ${since} ago. Try again in ${wait}.`);
}

/** Ends the cooldown early: the request never left. */
export async function clearCooldown(redis: Redis, request: ManualRequest, repeaterId: string) {
  await redis.del(cooldownKey(request, repeaterId));
}

/** Milliseconds until the repeater may be asked by hand again; 0 when it may be now. */
export async function cooldownLeft(redis: Redis, request: ManualRequest, repeaterId: string) {
  return Math.max(0, await redis.pttl(cooldownKey(request, repeaterId)));
}

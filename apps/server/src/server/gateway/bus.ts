// Redis channels and keys shared by the gateway (which owns sockets) and the web code (which
// only writes rows and publishes). Web code never touches a socket.
import type { Redis } from "ioredis";

export const PRESENCE_TTL_S = 60;

export const keys = {
  /** `${instanceId}:${connectionId}` of the replica holding the edge's socket. */
  edgeOwner: (edgeId: string) => `edge:${edgeId}:owner`,
  handshakeFailures: (ip: string) => `gw:fail:${ip}`,
};

export const channels = {
  /** Work for one replica: send a command, a radio test or a radio sync to an edge it holds. */
  instance: (instanceId: string) => `instance:${instanceId}:cmd`,
  /** Broadcast to every replica: close an edge's socket (revoked, rotated or replaced). */
  control: "gateway:control",
  /** Live UI updates for one user. */
  user: (userId: string) => `user:${userId}:events`,
};

export type InstanceMessage =
  /** `sealed`: the admin password for an enroll command, sealed for this command (see secrets.ts). */
  | { type: "command"; commandId: string; sealed?: string }
  | { type: "radio.test"; radioId: string }
  | { type: "radio.sync"; edgeId: string };

export type ControlMessage = {
  type: "kick";
  edgeId: string;
  reason: "revoked" | "rotated" | "replaced";
  /** Keep this connection (the one that replaced the others). */
  keep?: string;
};

export type UserEvent = {
  kind: "edge" | "radio" | "command" | "repeater" | "property";
  id: string;
  edgeId?: string;
};

export function ownerInstance(ownerValue: string | null): string | null {
  return ownerValue ? (ownerValue.split(":")[0] ?? null) : null;
}

/** Hands work to the replica that holds the edge's socket. Returns false if the edge is offline. */
export async function sendToEdgeOwner(
  redis: Redis,
  edgeId: string,
  message: InstanceMessage,
): Promise<boolean> {
  const instance = ownerInstance(await redis.get(keys.edgeOwner(edgeId)));
  if (!instance) return false;
  const receivers = await redis.publish(channels.instance(instance), JSON.stringify(message));
  return receivers > 0;
}

export async function kickEdge(redis: Redis, message: ControlMessage): Promise<void> {
  await redis.publish(channels.control, JSON.stringify(message));
}

export async function publishUserEvent(redis: Redis, userId: string, event: UserEvent): Promise<void> {
  await redis.publish(channels.user(userId), JSON.stringify(event));
}

export async function edgesOnline(redis: Redis, edgeIds: string[]): Promise<Set<string>> {
  if (edgeIds.length === 0) return new Set();
  const values = await redis.mget(edgeIds.map(keys.edgeOwner));
  return new Set(edgeIds.filter((_, i) => values[i]));
}

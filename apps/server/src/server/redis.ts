import { Redis } from "ioredis";
import { env } from "@/env";
import { logger } from "./logger";

const globalForRedis = globalThis as unknown as { atalayaRedis?: Redis };

export function redis(): Redis {
  if (globalForRedis.atalayaRedis) return globalForRedis.atalayaRedis;
  const client = new Redis(env().REDIS_URL, { maxRetriesPerRequest: 3, lazyConnect: false });
  client.on("error", (err) => logger.warn({ err: err.message }, "redis error"));
  return (globalForRedis.atalayaRedis = client);
}

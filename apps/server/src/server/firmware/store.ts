// The firmware file chosen for a radio, kept in Redis for the hour it takes to look at it, confirm it
// and for the edge to fetch it. One a radio: another choice replaces it.
import type { Redis } from "ioredis";
import type { FirmwareRole, FirmwareSourceInfo } from "../services/firmware";

export interface StoredFirmware {
  sha256: string;
  size: number;
  name: string;
  chip: string;
  role: FirmwareRole;
  source: FirmwareSourceInfo;
}

const KEEP_S = 60 * 60;
const key = (radioId: string) => `atalaya:firmware:${radioId}`;

export async function keepFirmware(redis: Redis, radioId: string, file: StoredFirmware, bytes: Buffer) {
  await redis
    .multi()
    .del(key(radioId))
    .hset(key(radioId), { about: JSON.stringify(file), sha256: file.sha256, bytes })
    .expire(key(radioId), KEEP_S)
    .exec();
}

export async function firmwareFor(redis: Redis, radioId: string): Promise<StoredFirmware | null> {
  const about = await redis.hget(key(radioId), "about");
  return about ? (JSON.parse(about) as StoredFirmware) : null;
}

/** The bytes of a file kept for one of these radios. */
export async function firmwareBytes(
  redis: Redis,
  radioIds: string[],
  sha256: string,
): Promise<Buffer | null> {
  for (const id of radioIds)
    if ((await redis.hget(key(id), "sha256")) === sha256) return redis.hgetBuffer(key(id), "bytes");
  return null;
}

/** Keeps the file long enough for the edge to come for it. */
export const holdFirmware = (redis: Redis, radioId: string) => redis.expire(key(radioId), KEEP_S);

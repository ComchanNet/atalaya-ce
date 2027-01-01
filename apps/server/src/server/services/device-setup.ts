// Setting up a new device from its owner's browser: which firmware there is for it. The browser writes
// it and talks to the device; see lib/device-setup.ts for the steps.
import { FLASH_BOARDS, type FlashBoard } from "@atalaya/driver-meshcore";
import type { Redis } from "ioredis";
import { ConflictError } from "../dal/errors";
import { downloadFirmware, firmwareReleases, type FirmwareRelease } from "../firmware/releases";

export interface OfferedFile {
  sha256: string;
  size: number;
}
export interface OfferedFirmware {
  board: FlashBoard;
  version: string;
  /** The release's page on GitHub. */
  page: string;
  /** The program alone, which leaves the device's settings. */
  app: OfferedFile;
  /** The whole flash, for a device that is erased first. */
  merged: OfferedFile;
}

async function releases(redis: Redis, get: typeof fetch): Promise<FirmwareRelease[]> {
  try {
    return (await firmwareReleases(redis, "atalaya", get)).releases;
  } catch (error) {
    // Its own message proposes to upload a file, which is not possible here.
    if (!(error instanceof ConflictError)) throw error;
    throw new ConflictError("Atalaya could not reach GitHub for the firmware. Try again later.");
  }
}

/** The newest files for each board there are any for. */
const newest = (list: FirmwareRelease[]) =>
  FLASH_BOARDS.flatMap((board) => {
    for (const release of list) {
      const app = release.files.find((f) => f.name.startsWith(`${board.variant}-`));
      if (app?.merged) return [{ board, release, app, merged: app.merged }];
    }
    return [];
  });

export async function offeredFirmware(redis: Redis, get: typeof fetch = fetch): Promise<OfferedFirmware[]> {
  return newest(await releases(redis, get)).map(({ board, release, app, merged }) => ({
    board,
    version: release.version,
    page: release.page,
    app: { sha256: app.sha256, size: app.size },
    merged: { sha256: merged.sha256, size: merged.size },
  }));
}

const KEEP_S = 60 * 60;

/** One of the files on offer, kept for an hour. Null: it is not one of them, or no longer. */
export async function offeredBytes(
  redis: Redis,
  sha256: string,
  get: typeof fetch = fetch,
): Promise<Buffer | null> {
  const file = newest(await releases(redis, get))
    .flatMap(({ app, merged }) => [app, merged])
    .find((f) => f.sha256 === sha256);
  if (!file) return null;
  const key = `atalaya:firmware-edge:${sha256}`;
  const kept = await redis.getBuffer(key);
  if (kept) return kept;
  const bytes = await downloadFirmware(file, get);
  await redis.set(key, bytes, "EX", KEEP_S);
  return bytes;
}

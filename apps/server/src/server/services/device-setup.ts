// Setting up a new device from its owner's browser: which firmware there is for it. The browser writes
// it and talks to the device; see lib/device-setup.ts for the steps.
import { FLASH_BOARDS, type FlashBoard } from "@atalaya/driver-meshcore";
import type { Redis } from "ioredis";
import { ConflictError } from "../dal/errors";
import { firmwareReleases } from "../firmware/releases";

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

/** The newest firmware for each board there is any for. */
export async function offeredFirmware(redis: Redis, get: typeof fetch = fetch): Promise<OfferedFirmware[]> {
  const { releases } = await firmwareReleases(redis, "atalaya", get).catch((error: unknown) => {
    // Its own message proposes to upload a file, which is not possible here.
    if (!(error instanceof ConflictError)) throw error;
    throw new ConflictError("Atalaya could not reach GitHub for the firmware. Try again later.");
  });
  return FLASH_BOARDS.flatMap((board) => {
    for (const { version, page, files } of releases) {
      const file = files.find((f) => f.name.startsWith(`${board.variant}-`));
      if (!file?.merged) continue;
      const { merged } = file;
      return {
        board,
        version,
        page,
        app: { sha256: file.sha256, size: file.size },
        merged: { sha256: merged.sha256, size: merged.size },
      };
    }
    return [];
  });
}

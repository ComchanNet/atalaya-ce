"use server";
// Installing firmware on a radio over USB (see services/firmware.ts). An uploaded file does not come
// this way but through api/radios/[id]/firmware: it is too large for an action.
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { actionCtx, actionFailure } from "@/server/action-context";
import type { FirmwareStage } from "@/lib/firmware-files";
import { firmwareReleases } from "@/server/firmware/releases";
import * as svc from "@/server/services/firmware";

const id = z.uuid();
const source = z.enum(["official", "observer"]);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);

type Failed = { ok: false; message: string };
export interface ReleaseChoice {
  version: string;
  stage: FirmwareStage;
  page: string;
  files: { board: string; sha256: string }[];
}

export async function firmwareReleasesAction(
  of: "official" | "observer",
): Promise<{ ok: true; releases: ReleaseChoice[] } | Failed> {
  const c = await actionCtx();
  try {
    const { releases } = await firmwareReleases(c.redis, source.parse(of));
    return {
      ok: true,
      releases: releases.map(({ version, stage, page, files }) => ({
        version,
        stage,
        page,
        files: files.map((f) => ({ board: f.board, sha256: f.sha256 })),
      })),
    };
  } catch (error) {
    return actionFailure(error);
  }
}

export async function prepareReleaseAction(input: {
  radioId: string;
  source: "official" | "observer";
  sha256: string;
}): Promise<{ ok: true; file: svc.PreparedFirmware } | Failed> {
  const c = await actionCtx();
  const i = z.object({ radioId: id, source, sha256 }).parse(input);
  try {
    return { ok: true, file: await svc.prepareRelease(c, i.radioId, i) };
  } catch (error) {
    return actionFailure(error);
  }
}

export async function installFirmwareAction(input: {
  radioId: string;
  sha256: string;
  boardConfirmed: boolean;
  wifi?: { ssid: string; password: string };
}): Promise<{ ok: true } | Failed> {
  const c = await actionCtx();
  const { radioId, wifi, ...i } = z
    .object({
      radioId: id,
      sha256,
      boardConfirmed: z.boolean(),
      wifi: z.object({ ssid: z.string().max(100), password: z.string().max(200) }).optional(),
    })
    .parse(input);
  try {
    await svc.installFirmware(c, radioId, { ...i, ...(wifi ? { wifi } : {}) });
  } catch (error) {
    return actionFailure(error);
  }
  revalidatePath("/edges/[id]", "page");
  return { ok: true };
}

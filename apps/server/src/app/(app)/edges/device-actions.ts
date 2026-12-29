"use server";
// Actions on a radio managed as itself (see services/radio-device.ts).
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { actionCtx, actionFailure } from "@/server/action-context";
import type { ActionState } from "@/server/errors";
import type { Ctx } from "@/server/services/edges";
import * as svc from "@/server/services/radio-device";
import type { ApplyConfigState, CliActionState } from "../repeaters/actions";

const id = z.uuid();

const deviceAction = (run: (c: Ctx, radioId: string) => Promise<unknown>, done: string) =>
  async function (formData: FormData): Promise<ActionState> {
    const c = await actionCtx();
    const radioId = id.parse(formData.get("radioId"));
    try {
      await run(c, radioId);
    } catch (error) {
      return actionFailure(error);
    }
    revalidatePath("/edges/[id]", "page");
    return { ok: true, message: done };
  };

export const readDeviceAction = deviceAction(svc.readDevice, "Reading the settings.");
export const checkDeviceAction = deviceAction(svc.checkDevice, "Asking the device.");
export const restartDeviceAction = deviceAction(svc.restartDevice, "Restarting the device.");
export const updateDeviceAction = deviceAction(svc.updateDevice, "Updating the device.");

export async function applyDeviceConfigAction(input: {
  radioId: string;
  baseSnapshotId: string;
  base: Record<string, string | number | boolean>;
  values: Record<string, string | boolean>;
  confirm?: string;
}): Promise<ApplyConfigState> {
  const c = await actionCtx();
  const few = (v: object) => Object.keys(v).length <= 64;
  const parsed = z
    .object({
      radioId: id,
      baseSnapshotId: id,
      base: z
        .record(z.string().max(64), z.union([z.string().max(200), z.number(), z.boolean()]))
        .refine(few, "Too many fields."),
      values: z
        .record(z.string().max(64), z.union([z.string().max(200), z.boolean()]))
        .refine(few, "Too many fields."),
      confirm: z.string().max(100).optional(),
    })
    .safeParse(input);
  if (!parsed.success) return { ok: false, message: "The form was not valid. Reload and try again." };
  const { radioId, baseSnapshotId, base, values, confirm } = parsed.data;
  try {
    const r = await svc.applyDeviceConfig(c, radioId, {
      baseId: baseSnapshotId,
      base,
      values,
      ...(confirm ? { confirm } : {}),
    });
    revalidatePath("/edges/[id]", "page");
    if (r.ok)
      return {
        ok: true,
        message: `Sending ${r.changes.length} change${r.changes.length === 1 ? "" : "s"}. Each is read back to check it.`,
      };
    if ("conflicts" in r)
      return {
        ok: false,
        conflicts: r.conflicts,
        message: "The same settings changed since you opened the form. Nothing was sent.",
      };
    return { ok: false, fieldErrors: r.fieldErrors, message: Object.values(r.fieldErrors)[0]! };
  } catch (error) {
    return actionFailure(error);
  }
}

export async function runDeviceCliAction(input: {
  radioId: string;
  line: string;
  confirm?: string;
}): Promise<CliActionState> {
  const c = await actionCtx();
  const parsed = z
    .object({ radioId: id, line: z.string().max(400), confirm: z.string().max(100).optional() })
    .safeParse(input);
  if (!parsed.success) return { ok: false, message: "That command could not be sent." };
  const { radioId, line, confirm } = parsed.data;
  try {
    return { ok: true, result: await svc.runDeviceCli(c, radioId, line, confirm ? { confirm } : {}) };
  } catch (error) {
    return actionFailure(error);
  }
}

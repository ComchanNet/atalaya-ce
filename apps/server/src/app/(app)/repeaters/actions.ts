"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { env } from "@/env";
import { auditUserAction } from "@/server/audit";
import { requireUser } from "@/server/auth/session";
import { db } from "@/server/db";
import type { ActionState } from "@/server/errors";
import { redis } from "@/server/redis";
import { sealKeyFrom } from "@/server/secrets";
import { ConflictError, NotFoundError, type Ctx } from "@/server/services/edges";
import * as svc from "@/server/services/repeaters";

async function ctx(): Promise<Ctx> {
  const user = await requireUser();
  return { db: db(), redis: redis(), userId: user.id, sealKey: sealKeyFrom(env().BETTER_AUTH_SECRET) };
}

function failure(error: unknown): { ok: false; message: string } {
  if (error instanceof NotFoundError || error instanceof ConflictError)
    return { ok: false, message: error.message };
  throw error;
}

const id = z.uuid();
// MeshCore passwords are at most 15 characters; other technologies may allow more.
const password = z.string().min(1, "Enter the repeater's admin password.").max(64);

type AddState = (ActionState & { repeaterId?: string }) | null;

export async function addRepeaterAction(_prev: AddState, formData: FormData): Promise<AddState> {
  const c = await ctx();
  const parsed = z
    .object({
      radioId: id,
      publicKey: z
        .string()
        .trim()
        .regex(/^[0-9a-fA-F]{64}$/, "Paste the full 64-character public key."),
      name: z.string().trim().max(64).optional(),
      password,
    })
    .safeParse({
      radioId: formData.get("radioId"),
      publicKey: formData.get("publicKey"),
      name: formData.get("name") || undefined,
      password: formData.get("password"),
    });
  if (!parsed.success) {
    const fieldErrors = Object.fromEntries(parsed.error.issues.map((i) => [String(i.path[0]), i.message]));
    return { ok: false, fieldErrors, message: Object.values(fieldErrors)[0] };
  }
  try {
    const { repeater, delivered } = await svc.addRepeater(c, parsed.data);
    await auditUserAction(c.userId, {
      action: "repeater.added",
      resourceType: "repeater",
      resourceId: repeater.id,
      details: { name: repeater.name, publicKey: repeater.publicKey, radioId: parsed.data.radioId },
    });
    revalidatePath("/", "layout");
    return delivered
      ? { ok: true, repeaterId: repeater.id }
      : { ok: false, repeaterId: repeater.id, message: "The edge went offline. Enter the password again." };
  } catch (error) {
    return failure(error);
  }
}

export async function enrolAgainAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const c = await ctx();
  const repeaterId = id.parse(formData.get("repeaterId"));
  const pw = password.safeParse(formData.get("password"));
  if (!pw.success) return { ok: false, fieldErrors: { password: pw.error.issues[0]!.message } };
  try {
    await svc.enrolAgain(c, repeaterId, pw.data);
    await auditUserAction(c.userId, {
      action: "repeater.enrol",
      resourceType: "repeater",
      resourceId: repeaterId,
    });
    revalidatePath(`/repeaters/${repeaterId}`);
    return { ok: true, message: "Logging in…" };
  } catch (error) {
    return failure(error);
  }
}

async function simple(
  formData: FormData,
  run: (c: Ctx, repeaterId: string) => Promise<unknown>,
  audit?: string,
) {
  const c = await ctx();
  const repeaterId = id.parse(formData.get("repeaterId"));
  try {
    await run(c, repeaterId);
    if (audit)
      await auditUserAction(c.userId, { action: audit, resourceType: "repeater", resourceId: repeaterId });
    revalidatePath(`/repeaters/${repeaterId}`);
    return { ok: true };
  } catch (error) {
    return failure(error);
  }
}

export async function readConfigAction(formData: FormData): Promise<ActionState> {
  const onlyMissing = formData.get("onlyMissing") === "1";
  return simple(formData, (c, r) => svc.readConfig(c, r, { onlyMissing }));
}

export async function sendAdvertAction(formData: FormData): Promise<ActionState> {
  return simple(formData, svc.sendAdvert, "repeater.advert");
}

export async function rebootAction(formData: FormData): Promise<ActionState> {
  return simple(formData, svc.rebootRepeater, "repeater.reboot");
}

export async function removeRepeaterAction(formData: FormData): Promise<ActionState> {
  const r = await simple(formData, svc.removeRepeater, "repeater.removed");
  if (!r.ok) return r;
  revalidatePath("/", "layout");
  redirect("/");
}

export async function refreshContactsAction(formData: FormData): Promise<ActionState> {
  const c = await ctx();
  try {
    const { delivered } = await svc.discoverOnRadio(c, id.parse(formData.get("radioId")));
    return delivered ? { ok: true } : { ok: false, message: "The edge is offline." };
  } catch (error) {
    return failure(error);
  }
}

"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { BATTERY_TYPES } from "@/lib/battery";
import { auditUserAction } from "@/server/audit";
import { actionCtx, actionFailure } from "@/server/action-context";
import type { ActionState } from "@/server/errors";
import { applyConfig, type ConflictRecord } from "@/server/services/config";
import type { Ctx } from "@/server/services/edges";
import * as cli from "@/server/services/cli";
import { ownProperties } from "@/server/services/properties";
import * as svc from "@/server/services/repeaters";
import { requestNeighbours } from "@/server/services/neighbours";
import * as routes from "@/server/services/routes";

const ctx = actionCtx;
const failure = actionFailure;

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
      propertyId: id.optional(),
      password,
    })
    .safeParse({
      radioId: formData.get("radioId"),
      publicKey: formData.get("publicKey"),
      name: formData.get("name") || undefined,
      propertyId: formData.get("propertyId") || undefined,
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
      details: {
        name: repeater.name,
        publicKey: repeater.publicKey,
        radioId: parsed.data.radioId,
        propertyId: repeater.propertyId,
      },
    });
    revalidatePath("/", "layout");
    return delivered
      ? { ok: true, repeaterId: repeater.id }
      : { ok: false, repeaterId: repeater.id, message: "The edge went offline. Enter the password again." };
  } catch (error) {
    return failure(error);
  }
}

/** For the Add a repeater dialog: the person's radios with the repeaters each has heard. */
export async function addOptionsAction() {
  const c = await ctx();
  const [radios, properties] = await Promise.all([svc.addOptions(c.db, c.userId), ownProperties(c)]);
  return {
    ok: true as const,
    properties,
    radios: radios.map(({ id, name, linkStatus, edgeName, contacts }) => ({
      id,
      name,
      linkStatus,
      edgeName,
      contacts: contacts.map((n) => ({ ...n, lastAdvertAt: n.lastAdvertAt?.toISOString() ?? null })),
    })),
  };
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

export async function requestTelemetryAction(formData: FormData): Promise<ActionState> {
  return simple(formData, svc.requestTelemetry, "repeater.telemetry");
}

export async function refreshNeighboursAction(formData: FormData): Promise<ActionState> {
  return simple(formData, requestNeighbours, "repeater.neighbours");
}

export async function sendAdvertAction(formData: FormData): Promise<ActionState> {
  return simple(formData, svc.sendAdvert, "repeater.advert");
}

export async function rebootAction(formData: FormData): Promise<ActionState> {
  return simple(formData, svc.rebootRepeater, "repeater.reboot");
}

export async function setBatteryAction(formData: FormData): Promise<ActionState> {
  const c = await ctx();
  try {
    await svc.setBattery(
      c,
      id.parse(formData.get("repeaterId")),
      z.enum(BATTERY_TYPES).parse(formData.get("battery")),
    );
    revalidatePath("/", "layout");
    return { ok: true };
  } catch (error) {
    return failure(error);
  }
}

export async function removeRepeaterAction(formData: FormData): Promise<ActionState> {
  const r = await simple(formData, svc.removeRepeater);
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

// ---- paths -------------------------------------------------------------------------------

const routeIdOf = (formData: FormData) => id.parse(formData.get("routeId"));

export async function chooseRouteAction(formData: FormData): Promise<ActionState> {
  const routeId = routeIdOf(formData);
  return simple(formData, (c, r) => routes.useRoute(c, r, routeId));
}

export async function floodNextAction(formData: FormData): Promise<ActionState> {
  return simple(formData, routes.floodNext);
}

export async function keepRouteAction(formData: FormData): Promise<ActionState> {
  return simple(formData, routes.keepRoute);
}

export async function forgetRouteAction(formData: FormData): Promise<ActionState> {
  const routeId = routeIdOf(formData);
  return simple(formData, (c, r) => routes.forgetRoute(c, r, routeId));
}

export async function testRouteAction(formData: FormData): Promise<ActionState> {
  return simple(formData, routes.testRoute, "repeater.route_test");
}

export async function addRouteAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const c = await ctx();
  const repeaterId = id.parse(formData.get("repeaterId"));
  try {
    await routes.addRoute(c, repeaterId, String(formData.get("path") ?? "").slice(0, 400));
    revalidatePath(`/repeaters/${repeaterId}`);
    return { ok: true, message: "Path added." };
  } catch (error) {
    return failure(error);
  }
}

export type ApplyConfigState = {
  ok: boolean;
  message?: string;
  fieldErrors?: Record<string, string>;
  conflicts?: ConflictRecord[];
} | null;

/** Sends the edited settings: only fields the person changed, each checked against the form's snapshot. */
export async function applyConfigAction(input: {
  repeaterId: string;
  baseSnapshotId: string;
  values: Record<string, string | boolean>;
  confirm?: string;
}): Promise<ApplyConfigState> {
  const c = await ctx();
  const parsed = z
    .object({
      repeaterId: id,
      baseSnapshotId: id,
      values: z
        .record(z.string().max(64), z.union([z.string().max(200), z.boolean()]))
        .refine((v) => Object.keys(v).length <= 64, "Too many fields."),
      confirm: z.string().max(100).optional(),
    })
    .safeParse(input);
  if (!parsed.success) return { ok: false, message: "The form was not valid. Reload and try again." };
  try {
    const r = await applyConfig(c, parsed.data.repeaterId, parsed.data);
    revalidatePath(`/repeaters/${parsed.data.repeaterId}`);
    if (r.ok)
      return {
        ok: true,
        message: `Sending ${r.changes.length} change${r.changes.length === 1 ? "" : "s"}. Each is read back to check it.`,
      };
    if ("conflicts" in r)
      return {
        ok: false,
        conflicts: r.conflicts,
        message: "Someone changed the same settings since you opened the form. Nothing was sent.",
      };
    return { ok: false, fieldErrors: r.fieldErrors, message: Object.values(r.fieldErrors)[0] };
  } catch (error) {
    return failure(error);
  }
}

// ---- remote CLI ------------------------------------------------------------------------------

export type CliActionState = { ok: true; result: cli.CliResult } | { ok: false; message: string };

export async function runCliAction(input: {
  repeaterId: string;
  line: string;
  confirm?: string;
}): Promise<CliActionState> {
  const c = await ctx();
  const parsed = z
    .object({ repeaterId: id, line: z.string().max(400), confirm: z.string().max(100).optional() })
    .safeParse(input);
  if (!parsed.success) return { ok: false, message: "That command could not be sent." };
  try {
    const result = await cli.runCli(c, parsed.data.repeaterId, parsed.data.line, {
      ...(parsed.data.confirm ? { confirm: parsed.data.confirm } : {}),
    });
    return { ok: true, result };
  } catch (error) {
    return failure(error);
  }
}

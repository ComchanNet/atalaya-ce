"use server";
import { pathHashSizeSchema, transportSchema, type TransportConfig } from "@atalaya/protocol";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { env } from "@/env";
import { auditUserAction } from "@/server/audit";
import { requireUser } from "@/server/auth/session";
import { db } from "@/server/db";
import type { ActionState } from "@/server/errors";
import { redis } from "@/server/redis";
import * as svc from "@/server/services/edges";

type KeyState = (ActionState & { key?: string; edgeId?: string }) | null;

async function ctx() {
  const user = await requireUser();
  return { db: db(), redis: redis(), userId: user.id } satisfies svc.Ctx;
}

function failure(error: unknown): { ok: false; message: string } {
  if (error instanceof svc.NotFoundError || error instanceof svc.ConflictError)
    return { ok: false, message: error.message };
  throw error;
}

const id = z.uuid();

// ---- edges -----------------------------------------------------------------------------------

export async function createEdgeAction(_prev: KeyState, formData: FormData): Promise<KeyState> {
  const c = await ctx();
  const name = z.string().trim().min(1, "Enter a name.").max(80).safeParse(formData.get("name"));
  if (!name.success) return { ok: false, fieldErrors: { name: name.error.issues[0]!.message } };
  const { edge, key } = await svc.createEdge(c, name.data);
  await auditUserAction(c.userId, {
    action: "edge.created",
    resourceType: "edge",
    resourceId: edge.id,
    details: { name: edge.name, keyPrefix: edge.keyPrefix },
  });
  revalidatePath("/edges");
  return { ok: true, key, edgeId: edge.id, message: `Created ${edge.name}.` };
}

export async function rotateEdgeKeyAction(_prev: KeyState, formData: FormData): Promise<KeyState> {
  const c = await ctx();
  const edgeId = id.parse(formData.get("edgeId"));
  try {
    const { key } = await svc.rotateEdgeKey(c, edgeId);
    await auditUserAction(c.userId, { action: "edge.key_rotated", resourceType: "edge", resourceId: edgeId });
    revalidatePath(`/edges/${edgeId}`);
    return { ok: true, key, edgeId, message: "New key created. The old key no longer works." };
  } catch (error) {
    return failure(error);
  }
}

export async function revokeEdgeAction(formData: FormData): Promise<ActionState> {
  const c = await ctx();
  const edgeId = id.parse(formData.get("edgeId"));
  try {
    await svc.revokeEdge(c, edgeId);
  } catch (error) {
    return failure(error);
  }
  await auditUserAction(c.userId, { action: "edge.revoked", resourceType: "edge", resourceId: edgeId });
  revalidatePath(`/edges/${edgeId}`);
  revalidatePath("/edges");
  return { ok: true, message: "Key revoked. The edge was disconnected." };
}

export async function deleteEdgeAction(formData: FormData): Promise<ActionState> {
  const c = await ctx();
  const edgeId = id.parse(formData.get("edgeId"));
  try {
    await svc.deleteEdge(c, edgeId);
  } catch (error) {
    return failure(error);
  }
  await auditUserAction(c.userId, { action: "edge.deleted", resourceType: "edge", resourceId: edgeId });
  revalidatePath("/edges");
  return { ok: true, message: "Edge deleted." };
}

// ---- radios ----------------------------------------------------------------------------------

function transportFromForm(formData: FormData): z.ZodSafeParseResult<TransportConfig> {
  const kind = formData.get("transport");
  const raw =
    kind === "usb"
      ? { kind, path: String(formData.get("path") ?? "").trim() }
      : kind === "tcp"
        ? { kind, host: String(formData.get("host") ?? "").trim(), port: Number(formData.get("port")) }
        : {
            kind,
            seed: String(formData.get("seed") ?? "").trim(),
            repeaters: Number(formData.get("repeaters") ?? 3),
          };
  return transportSchema.safeParse(raw);
}

export async function createRadioAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const c = await ctx();
  const edgeId = id.parse(formData.get("edgeId"));
  const name = z.string().trim().min(1, "Enter a name.").max(64).safeParse(formData.get("name"));
  const transport = transportFromForm(formData);
  const fieldErrors: Record<string, string> = {};
  if (!name.success) fieldErrors.name = name.error.issues[0]!.message;
  if (!transport.success) {
    const issue = transport.error.issues[0]!;
    fieldErrors[String(issue.path[0] ?? "transport")] = issue.message;
  } else if (transport.data.kind === "simulated" && !env().ATALAYA_DEV_RADIOS) {
    fieldErrors.transport = "Simulated radios are available only when ATALAYA_DEV_RADIOS=true.";
  }
  if (Object.keys(fieldErrors).length || !name.success || !transport.success)
    return { ok: false, fieldErrors };
  try {
    const radio = await svc.createRadio(c, edgeId, {
      name: name.data,
      technology: "meshcore",
      transport: transport.data,
    });
    await auditUserAction(c.userId, {
      action: "radio.created",
      resourceType: "radio",
      resourceId: radio.id,
      details: { edgeId, name: radio.name, transport: transport.data },
    });
    // Test straight away: that is the next step anyway.
    await svc.testRadio(c, radio.id);
  } catch (error) {
    return failure(error);
  }
  revalidatePath(`/edges/${edgeId}`);
  return { ok: true, message: "Radio added. Testing it now." };
}

/** Changes how the edge reaches a radio: its port, or its address on the network. */
export async function setRadioConnectionAction(formData: FormData): Promise<ActionState> {
  const c = await ctx();
  const radioId = id.parse(formData.get("radioId"));
  const transport = transportFromForm(formData);
  if (!transport.success) {
    const issue = transport.error.issues[0]!;
    return { ok: false, fieldErrors: { [String(issue.path[0] ?? "transport")]: issue.message } };
  }
  try {
    const { from } = await svc.setRadioConnection(c, radioId, transport.data);
    await auditUserAction(c.userId, {
      action: "radio.connection_changed",
      resourceType: "radio",
      resourceId: radioId,
      details: { from, to: transport.data },
    });
  } catch (error) {
    return failure(error);
  }
  revalidatePath("/edges/[id]", "page");
  return { ok: true, message: "Saved. The edge connects to the radio there." };
}

/** Attaches a device's own radio, or moves it here from the edge that has it. */
export async function attachDeviceRadioAction(formData: FormData): Promise<ActionState> {
  const c = await ctx();
  const edgeId = id.parse(formData.get("edgeId"));
  let done: Awaited<ReturnType<typeof svc.attachDeviceRadio>>;
  try {
    done = await svc.attachDeviceRadio(c, edgeId);
  } catch (error) {
    return failure(error);
  }
  const { radio, moved, movedFrom } = done;
  await auditUserAction(c.userId, {
    action: moved ? "radio.moved" : "radio.attached",
    resourceType: "radio",
    resourceId: radio.id,
    details: { edgeId, name: radio.name, ...(movedFrom ? { from: movedFrom } : {}) },
  });
  revalidatePath("/edges/[id]", "page");
  return { ok: true, message: moved ? `Moved ${radio.name} here.` : `Attached ${radio.name}.` };
}

const radioAction = (
  action: string,
  run: (c: svc.Ctx, radioId: string, formData: FormData) => Promise<unknown>,
  done: string,
) =>
  async function (formData: FormData): Promise<ActionState> {
    const c = await ctx();
    const radioId = id.parse(formData.get("radioId"));
    try {
      await run(c, radioId, formData);
    } catch (error) {
      return failure(error);
    }
    await auditUserAction(c.userId, { action, resourceType: "radio", resourceId: radioId });
    revalidatePath("/edges/[id]", "page");
    return { ok: true, message: done };
  };

export const testRadioAction = radioAction(
  "radio.test_requested",
  (c, r) => svc.testRadio(c, r),
  "Testing the radio…",
);
export const confirmRadioAction = radioAction(
  "radio.confirmed",
  (c, r) => svc.confirmRadio(c, r),
  "Radio confirmed. The edge is connecting it.",
);
export const disableRadioAction = radioAction(
  "radio.disabled",
  (c, r) => svc.setRadioEnabled(c, r, false),
  "Radio disabled.",
);
export const enableRadioAction = radioAction(
  "radio.enabled",
  (c, r) => svc.setRadioEnabled(c, r, true),
  "Radio enabled.",
);
export const removeRadioAction = radioAction(
  "radio.removed",
  (c, r) => svc.removeRadio(c, r),
  "Radio removed.",
);

/** The hop hash size the radio uses for floods it starts, set on it whenever the edge connects. */
export async function setPathHashSizeAction(formData: FormData): Promise<ActionState> {
  const c = await ctx();
  const radioId = id.parse(formData.get("radioId"));
  const size = pathHashSizeSchema.safeParse(Number(formData.get("pathHashSize")));
  if (!size.success) return { ok: false, message: "Choose 1, 2 or 3 bytes." };
  try {
    await svc.setRadioSettings(c, radioId, { pathHashSize: size.data });
  } catch (error) {
    return failure(error);
  }
  await auditUserAction(c.userId, {
    action: "radio.settings_changed",
    resourceType: "radio",
    resourceId: radioId,
    details: { pathHashSize: size.data },
  });
  revalidatePath("/edges/[id]", "page");
  return { ok: true, message: "Saved. The edge reconnects to the radio to set it." };
}

// ---- commands --------------------------------------------------------------------------------

async function command(input: svc.CommandInput, action: string): Promise<ActionState> {
  const c = await ctx();
  let result;
  try {
    result = await svc.requestCommand(c, input);
  } catch (error) {
    return failure(error);
  }
  await auditUserAction(c.userId, {
    action,
    resourceType: "radio",
    resourceId: input.radioId,
    commandId: result.command.id,
    details: { kind: input.kind, target: input.targetPublicKey, operations: input.operations },
  });
  revalidatePath("/edges/[id]", "page");
  return {
    ok: true,
    message: result.delivered
      ? "Sent to the edge."
      : "The edge is offline; the command will run when it reconnects.",
  };
}

export async function discoverNodesAction(formData: FormData): Promise<ActionState> {
  const radioId = id.parse(formData.get("radioId"));
  return command(
    { radioId, kind: "discover", operations: [{ kind: "discover" }], priority: "read", timeoutMs: 30_000 },
    "command.discover",
  );
}

export async function checkNodeStatusAction(formData: FormData): Promise<ActionState> {
  const radioId = id.parse(formData.get("radioId"));
  const publicKey = z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .parse(formData.get("publicKey"));
  return command(
    {
      radioId,
      kind: "telemetry",
      targetPublicKey: publicKey,
      // Logins never carry a password: an enrolled radio gets its saved rights.
      operations: [{ kind: "login", role: "guest" }, { kind: "status" }],
      priority: "interactive",
      timeoutMs: 30_000,
    },
    "command.status_check",
  );
}

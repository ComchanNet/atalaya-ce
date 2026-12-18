"use server";
import { GRANT_ROLES } from "@atalaya/auth-policy";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { actionCtx, actionFailure } from "@/server/action-context";
import type { ActionState } from "@/server/errors";
import * as svc from "@/server/services/sharing";

const id = z.uuid();
const role = z.enum(GRANT_ROLES);
const resource = z.object({ type: z.enum(["property", "repeater"]), id });

const pathOf = (r: { type: "property" | "repeater"; id: string }) =>
  r.type === "property" ? `/properties/${r.id}` : `/repeaters/${r.id}`;

export async function shareAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const c = await actionCtx();
  const parsed = z
    .object({
      resource,
      identifier: z.string().trim().min(1, "Enter a username or email.").max(254),
      role,
    })
    .safeParse({
      resource: { type: formData.get("resourceType"), id: formData.get("resourceId") },
      identifier: formData.get("identifier"),
      role: formData.get("role"),
    });
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    return { ok: false, fieldErrors: { [String(issue.path[0])]: issue.message } };
  }
  try {
    const { user, created } = await svc.share(
      c,
      parsed.data.resource,
      parsed.data.identifier,
      parsed.data.role,
    );
    revalidatePath(pathOf(parsed.data.resource));
    revalidatePath("/sharing");
    return {
      ok: true,
      message: created
        ? `Shared with ${user.name}. They will get an email.`
        : `${user.name}'s role was changed.`,
    };
  } catch (error) {
    return actionFailure(error);
  }
}

export async function changeGrantAction(formData: FormData): Promise<ActionState> {
  const c = await actionCtx();
  try {
    const grant = await svc.changeGrant(
      c,
      id.parse(formData.get("grantId")),
      role.parse(formData.get("role")),
    );
    revalidatePath(pathOf({ type: grant.resourceType, id: grant.resourceId }));
    revalidatePath("/sharing");
    return { ok: true };
  } catch (error) {
    return actionFailure(error);
  }
}

export async function removeGrantAction(formData: FormData): Promise<ActionState> {
  const c = await actionCtx();
  try {
    const grant = await svc.removeGrant(c, id.parse(formData.get("grantId")));
    revalidatePath(pathOf({ type: grant.resourceType, id: grant.resourceId }));
    revalidatePath("/sharing");
    revalidatePath("/", "layout");
    return { ok: true };
  } catch (error) {
    return actionFailure(error);
  }
}

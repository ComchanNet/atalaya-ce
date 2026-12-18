"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { actionCtx, actionFailure } from "@/server/action-context";
import type { ActionState } from "@/server/errors";
import * as svc from "@/server/services/properties";

const id = z.uuid();

const propertySchema = z.object({
  name: z.string().trim().min(1, "Enter a name.").max(80),
  description: z.string().trim().max(500).optional(),
  location: z.string().trim().max(120).optional(),
});

function parseProperty(formData: FormData) {
  return propertySchema.safeParse({
    name: formData.get("name"),
    description: formData.get("description") || undefined,
    location: formData.get("location") || undefined,
  });
}

const fieldErrors = (error: z.ZodError) =>
  Object.fromEntries(error.issues.map((i) => [String(i.path[0]), i.message]));

type CreateState = (ActionState & { propertyId?: string }) | null;

export async function createPropertyAction(_prev: CreateState, formData: FormData): Promise<CreateState> {
  const c = await actionCtx();
  const parsed = parseProperty(formData);
  if (!parsed.success) return { ok: false, fieldErrors: fieldErrors(parsed.error) };
  const property = await svc.createProperty(c, parsed.data);
  revalidatePath("/", "layout");
  redirect(`/properties/${property.id}`);
}

export async function updatePropertyAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const c = await actionCtx();
  const propertyId = id.parse(formData.get("propertyId"));
  const parsed = parseProperty(formData);
  if (!parsed.success) return { ok: false, fieldErrors: fieldErrors(parsed.error) };
  try {
    await svc.updateProperty(c, propertyId, parsed.data);
    revalidatePath("/", "layout");
    return { ok: true, message: "Saved." };
  } catch (error) {
    return actionFailure(error);
  }
}

export async function deletePropertyAction(formData: FormData): Promise<ActionState> {
  const c = await actionCtx();
  try {
    await svc.deleteProperty(c, id.parse(formData.get("propertyId")));
  } catch (error) {
    return actionFailure(error);
  }
  revalidatePath("/", "layout");
  redirect("/properties");
}

/** Puts a repeater in a property, or takes it out when `propertyId` is empty. */
export async function setRepeaterPropertyAction(formData: FormData): Promise<ActionState> {
  const c = await actionCtx();
  const repeaterId = id.parse(formData.get("repeaterId"));
  const raw = formData.get("propertyId");
  try {
    await svc.setRepeaterProperty(c, repeaterId, raw ? id.parse(raw) : null);
    revalidatePath("/", "layout");
    return { ok: true };
  } catch (error) {
    return actionFailure(error);
  }
}

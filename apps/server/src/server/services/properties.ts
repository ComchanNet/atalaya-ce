// Properties: named groups of repeaters with one owner, shared as a whole. A repeater belongs to
// at most one property, owned by the repeater's owner.
import { properties, repeaters, users } from "@atalaya/db";
import { and, asc, eq } from "drizzle-orm";
import { ConflictError, NotFoundError, accessibleRepeaters, requireProperty, requireRepeater } from "../dal";
import { publishUserEvent } from "../gateway/bus";
import { audit } from "./audit";
import type { Ctx } from "./edges";
import { dropGrants } from "./sharing";

export interface PropertyInput {
  name: string;
  description?: string | null;
  location?: string | null;
}

export async function createProperty(ctx: Ctx, input: PropertyInput) {
  const [property] = await ctx.db
    .insert(properties)
    .values({
      ownerId: ctx.userId,
      name: input.name,
      description: input.description || null,
      location: input.location || null,
    })
    .returning();
  await audit(ctx, {
    action: "property.created",
    resourceType: "property",
    resourceId: property!.id,
    details: { name: property!.name },
  });
  return property!;
}

export async function updateProperty(ctx: Ctx, propertyId: string, input: PropertyInput) {
  const { property } = await requireProperty(ctx, propertyId, "property:edit");
  const [updated] = await ctx.db
    .update(properties)
    .set({ name: input.name, description: input.description || null, location: input.location || null })
    .where(eq(properties.id, propertyId))
    .returning();
  await audit(ctx, {
    action: "property.updated",
    resourceType: "property",
    resourceId: propertyId,
    details: {
      name: updated!.name,
      ...(property.name !== updated!.name ? { previousName: property.name } : {}),
    },
  });
  return updated!;
}

/** Deletes a property and its grants. Its repeaters stay, outside any property. */
export async function deleteProperty(ctx: Ctx, propertyId: string) {
  const { property } = await requireProperty(ctx, propertyId, "property:delete");
  await ctx.db.transaction(async (tx) => {
    await tx.update(repeaters).set({ propertyId: null }).where(eq(repeaters.propertyId, propertyId));
    await dropGrants({ ...ctx, db: tx as unknown as Ctx["db"] }, { type: "property", id: propertyId });
    await tx.delete(properties).where(eq(properties.id, propertyId));
  });
  await audit(ctx, {
    action: "property.deleted",
    resourceType: "property",
    resourceId: propertyId,
    details: { name: property.name },
  });
}

/** Puts a repeater in a property of the same owner, or takes it out (`null`). */
export async function setRepeaterProperty(ctx: Ctx, repeaterId: string, propertyId: string | null) {
  const { repeater } = await requireRepeater(ctx, repeaterId, "repeater:move");
  if (repeater.propertyId === propertyId) return;
  if (propertyId) {
    const [property] = await ctx.db
      .select({ id: properties.id, ownerId: properties.ownerId })
      .from(properties)
      .where(eq(properties.id, propertyId));
    if (!property) throw new NotFoundError("Property not found");
    if (property.ownerId !== repeater.ownerId)
      throw new ConflictError("A repeater can only go in a property with the same owner.");
  }
  await ctx.db.update(repeaters).set({ propertyId }).where(eq(repeaters.id, repeaterId));
  await audit(ctx, {
    action: "repeater.property_changed",
    resourceType: "repeater",
    resourceId: repeaterId,
    details: { propertyId, previousPropertyId: repeater.propertyId },
  });
  await publishUserEvent(ctx.redis, ctx.userId, { kind: "repeater", id: repeaterId });
}

/** A property with its repeaters, for anyone who can see it. */
export async function propertyDetail(ctx: Ctx, propertyId: string) {
  const { property, role } = await requireProperty(ctx, propertyId, "property:view");
  const [owner] = await ctx.db.select({ name: users.name }).from(users).where(eq(users.id, property.ownerId));
  // Every repeater in the property is reachable through it, so the property role covers them all.
  const reps = (await accessibleRepeaters(ctx.db, ctx.userId)).filter((r) => r.propertyId === propertyId);
  return { property, role, ownerName: owner?.name ?? "", repeaters: reps };
}

/** The owner's own properties, for pickers. */
export function ownProperties(ctx: Ctx) {
  return ctx.db
    .select({ id: properties.id, name: properties.name })
    .from(properties)
    .where(and(eq(properties.ownerId, ctx.userId)))
    .orderBy(asc(properties.name));
}

// The data access layer (plan §8): the one place that resolves a user's role on a property or
// repeater and checks it against the policy package. Pages, Server Actions and services call
// these functions; nothing else checks permissions. Edges and radios stay owner-only and are
// checked by ownership in their services.
import {
  can,
  effectiveRole,
  type Capability,
  type GrantRole,
  type ResourceType,
  type Role,
} from "@atalaya/auth-policy";
import { edges, grants, properties, radios, repeaters, users, type Database } from "@atalaya/db";
import { and, asc, eq, inArray, or, type SQL } from "drizzle-orm";
import { ForbiddenError, NotFoundError } from "./errors";

export { ConflictError, ForbiddenError, NotFoundError, isUserError } from "./errors";

interface Actor {
  db: Database;
  userId: string;
}

/** The user's grants, by resource. */
export async function grantsOf(db: Database, userId: string) {
  const rows = await db
    .select({ resourceType: grants.resourceType, resourceId: grants.resourceId, role: grants.role })
    .from(grants)
    .where(eq(grants.userId, userId));
  const repeater = new Map<string, GrantRole>();
  const property = new Map<string, GrantRole>();
  for (const r of rows) (r.resourceType === "repeater" ? repeater : property).set(r.resourceId, r.role);
  return { repeater, property };
}

type Grants = Awaited<ReturnType<typeof grantsOf>>;

const repeaterRoleFrom = (
  g: Grants,
  userId: string,
  rep: { id: string; ownerId: string; propertyId: string | null },
): Role | null =>
  effectiveRole({
    isOwner: rep.ownerId === userId,
    grants: [g.repeater.get(rep.id), rep.propertyId ? g.property.get(rep.propertyId) : undefined],
  });

const propertyRoleFrom = (g: Grants, userId: string, prop: { id: string; ownerId: string }): Role | null =>
  effectiveRole({ isOwner: prop.ownerId === userId, grants: [g.property.get(prop.id)] });

/** The user's role on a repeater, or null when they have no access. */
export async function repeaterRole(
  db: Database,
  userId: string,
  rep: { id: string; ownerId: string; propertyId: string | null },
): Promise<Role | null> {
  return repeaterRoleFrom(await grantsOf(db, userId), userId, rep);
}

/**
 * Loads a repeater the user may act on. No access at all reads as "not found", so a repeater's
 * existence is not revealed; access without the capability is "forbidden".
 */
export async function requireRepeater({ db, userId }: Actor, repeaterId: string, capability: Capability) {
  const [repeater] = await db.select().from(repeaters).where(eq(repeaters.id, repeaterId)).limit(1);
  const role = repeater ? await repeaterRole(db, userId, repeater) : null;
  if (!repeater || !role) throw new NotFoundError("Repeater not found");
  if (!can(role, capability)) throw new ForbiddenError();
  return { repeater, role };
}

export async function requireProperty({ db, userId }: Actor, propertyId: string, capability: Capability) {
  const [property] = await db.select().from(properties).where(eq(properties.id, propertyId)).limit(1);
  const role = property ? propertyRoleFrom(await grantsOf(db, userId), userId, property) : null;
  if (!property || !role) throw new NotFoundError("Property not found");
  if (!can(role, capability)) throw new ForbiddenError();
  return { property, role };
}

/** Either kind of resource, for sharing. */
export async function requireResource(
  actor: Actor,
  resource: { type: ResourceType; id: string },
  capability: Capability,
) {
  if (resource.type === "repeater") {
    const { repeater, role } = await requireRepeater(actor, resource.id, capability);
    return { ownerId: repeater.ownerId, name: repeater.name, role, propertyId: repeater.propertyId };
  }
  const { property, role } = await requireProperty(actor, resource.id, capability);
  return { ownerId: property.ownerId, name: property.name, role, propertyId: null };
}

/** Repeaters the user can see, with their role on each. */
export async function accessibleRepeaters(db: Database, userId: string) {
  const g = await grantsOf(db, userId);
  const reach: SQL[] = [eq(repeaters.ownerId, userId)];
  if (g.repeater.size) reach.push(inArray(repeaters.id, [...g.repeater.keys()]));
  if (g.property.size) reach.push(inArray(repeaters.propertyId, [...g.property.keys()]));
  const rows = await db
    .select({
      id: repeaters.id,
      name: repeaters.name,
      publicKey: repeaters.publicKey,
      status: repeaters.status,
      firmwareVersion: repeaters.firmwareVersion,
      lastSeenAt: repeaters.lastSeenAt,
      telemetryIntervalMin: repeaters.telemetryIntervalMin,
      battery: repeaters.battery,
      ownerId: repeaters.ownerId,
      ownerName: users.name,
      propertyId: repeaters.propertyId,
      propertyName: properties.name,
      radioId: radios.id,
      radioName: radios.name,
      edgeId: edges.id,
      edgeName: edges.name,
    })
    .from(repeaters)
    .innerJoin(radios, eq(radios.id, repeaters.radioId))
    .innerJoin(edges, eq(edges.id, radios.edgeId))
    .innerJoin(users, eq(users.id, repeaters.ownerId))
    .leftJoin(properties, eq(properties.id, repeaters.propertyId))
    .where(or(...reach))
    .orderBy(asc(repeaters.name));
  return rows.map((r) => ({ ...r, role: repeaterRoleFrom(g, userId, r)! }));
}

/** Properties the user can see, with their role on each. */
export async function accessibleProperties(db: Database, userId: string) {
  const g = await grantsOf(db, userId);
  const reach: SQL[] = [eq(properties.ownerId, userId)];
  if (g.property.size) reach.push(inArray(properties.id, [...g.property.keys()]));
  const rows = await db
    .select({
      id: properties.id,
      name: properties.name,
      description: properties.description,
      location: properties.location,
      ownerId: properties.ownerId,
      ownerName: users.name,
      createdAt: properties.createdAt,
    })
    .from(properties)
    .innerJoin(users, eq(users.id, properties.ownerId))
    .where(or(...reach))
    .orderBy(asc(properties.name));
  return rows.map((p) => ({ ...p, role: propertyRoleFrom(g, userId, p)! }));
}

/** Everyone who can see a repeater: its owner and every grantee on it or its property. */
export async function repeaterAudience(db: Database, repeaterId: string): Promise<string[]> {
  const [rep] = await db
    .select({ ownerId: repeaters.ownerId, propertyId: repeaters.propertyId })
    .from(repeaters)
    .where(eq(repeaters.id, repeaterId));
  if (!rep) return [];
  const reach: SQL[] = [and(eq(grants.resourceType, "repeater"), eq(grants.resourceId, repeaterId))!];
  if (rep.propertyId)
    reach.push(and(eq(grants.resourceType, "property"), eq(grants.resourceId, rep.propertyId))!);
  const rows = await db
    .select({ userId: grants.userId })
    .from(grants)
    .where(or(...reach));
  return [...new Set([rep.ownerId, ...rows.map((r) => r.userId)])];
}

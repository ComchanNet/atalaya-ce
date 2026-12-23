// Sharing: grants on properties and repeaters. A grant names an existing account by username or
// email (there is no sign-up). Owners and Admins manage grants within their reach; the owner is
// never a grant, so cannot be removed or downgraded. Every change is audited, and a new grantee
// gets an email notice through the mail queue.
import { limit } from "../rate-limit";
import {
  can,
  checkGrantChange,
  roleLabel,
  type GrantProblem,
  type GrantRole,
  type ResourceType,
} from "@atalaya/auth-policy";
import { grants, properties, repeaters, users } from "@atalaya/db";
import { and, asc, eq, ilike, inArray, or } from "drizzle-orm";
import { ConflictError, ForbiddenError, NotFoundError, requireResource } from "../dal";
import { publishUserEvent } from "../gateway/bus";
import { emit } from "../notifications/queue";
import { audit } from "./audit";
import type { Ctx } from "./edges";

export interface ResourceRef {
  type: ResourceType;
  id: string;
}

const problemMessage: Record<GrantProblem, string> = {
  forbidden: "Only the owner and Admins can manage sharing.",
  owner: "The owner always has full access; ownership is not a grant.",
  self: "You cannot change your own access.",
};

const viewCapability = (type: ResourceType) => (type === "property" ? "property:view" : "repeater:view");

function refuse(problem: GrantProblem | null) {
  if (problem)
    throw problem === "forbidden"
      ? new ForbiddenError(problemMessage[problem])
      : new ConflictError(problemMessage[problem]);
}

/** Who has access, for people who may manage it. */
export async function listGrants(ctx: Ctx, resource: ResourceRef) {
  const r = await requireResource(ctx, resource, "grants:manage");
  const [owner] = await ctx.db
    .select({ id: users.id, name: users.name, username: users.username, email: users.email })
    .from(users)
    .where(eq(users.id, r.ownerId));
  const rows = await ctx.db
    .select({
      id: grants.id,
      role: grants.role,
      createdAt: grants.createdAt,
      userId: users.id,
      name: users.name,
      username: users.username,
      email: users.email,
    })
    .from(grants)
    .innerJoin(users, eq(users.id, grants.userId))
    .where(and(eq(grants.resourceType, resource.type), eq(grants.resourceId, resource.id)))
    .orderBy(asc(users.name));
  return { resource: r, owner: owner!, grants: rows };
}

/** Finds an active account by username or email, case-insensitively. */
async function findAccount(ctx: Ctx, identifier: string) {
  const needle = identifier.trim().replace(/^@/, "");
  const [user] = await ctx.db
    .select({ id: users.id, name: users.name, email: users.email, banned: users.banned })
    .from(users)
    .where(
      or(
        ilike(users.username, needle.replace(/[%_\\]/g, "\\$&")),
        ilike(users.email, needle.replace(/[%_\\]/g, "\\$&")),
      ),
    )
    .limit(1);
  if (!user || user.banned)
    throw new NotFoundError(
      "No account has that username or email. Accounts are created by a site admin; ask one to add this person first.",
    );
  return user;
}

/** Gives someone access, or changes the role they already have. */
export async function share(ctx: Ctx, resource: ResourceRef, identifier: string, role: GrantRole) {
  await limit(ctx.redis, "share", ctx.userId);
  // Seeing the resource is enough to ask; the policy check below decides, with a clear reason.
  const r = await requireResource(ctx, resource, viewCapability(resource.type));
  // Before the lookup, so someone who may not share learns nothing about who has an account.
  if (!can(r.role, "grants:manage")) refuse("forbidden");
  const target = await findAccount(ctx, identifier);
  refuse(
    checkGrantChange({
      actorRole: r.role,
      targetIsOwner: target.id === r.ownerId,
      targetIsActor: target.id === ctx.userId,
      action: "set",
    }),
  );
  const [existing] = await ctx.db
    .select()
    .from(grants)
    .where(
      and(
        eq(grants.userId, target.id),
        eq(grants.resourceType, resource.type),
        eq(grants.resourceId, resource.id),
      ),
    );
  if (existing?.role === role) throw new ConflictError(`${target.name} is already ${roleLabel[role]} here.`);

  const [grant] = existing
    ? await ctx.db
        .update(grants)
        .set({ role, grantedBy: ctx.userId })
        .where(eq(grants.id, existing.id))
        .returning()
    : await ctx.db
        .insert(grants)
        .values({
          userId: target.id,
          resourceType: resource.type,
          resourceId: resource.id,
          role,
          grantedBy: ctx.userId,
        })
        .returning();
  await audit(ctx, {
    action: existing ? "grant.changed" : "grant.created",
    resourceType: resource.type,
    resourceId: resource.id,
    details: {
      grantId: grant!.id,
      userId: target.id,
      role,
      ...(existing ? { previousRole: existing.role } : {}),
    },
  });

  if (!existing) {
    const [actor] = await ctx.db.select({ name: users.name }).from(users).where(eq(users.id, ctx.userId));
    // Sent by email by default; the grantee can turn it off in their notification settings.
    await emit(ctx.redis, {
      event: "share.received",
      details: { sharedBy: actor?.name ?? "Someone", resourceName: r.name, role },
      resource,
      userIds: [target.id],
      actorId: ctx.userId,
      dedupKey: `share.received:${grant!.id}`,
    });
  }
  await publishUserEvent(ctx.redis, target.id, { kind: resource.type, id: resource.id });
  return { grant: grant!, user: target, created: !existing };
}

async function loadGrant(ctx: Ctx, grantId: string) {
  const [grant] = await ctx.db.select().from(grants).where(eq(grants.id, grantId)).limit(1);
  if (!grant) throw new NotFoundError("That access was already removed.");
  // People can always see their own grant's resource; others need to see the resource too.
  const r = await requireResource(
    ctx,
    { type: grant.resourceType, id: grant.resourceId },
    viewCapability(grant.resourceType),
  );
  return { grant, r };
}

export async function changeGrant(ctx: Ctx, grantId: string, role: GrantRole) {
  const { grant, r } = await loadGrant(ctx, grantId);
  refuse(
    checkGrantChange({
      actorRole: r.role,
      targetIsOwner: false,
      targetIsActor: grant.userId === ctx.userId,
      action: "set",
    }),
  );
  if (grant.role === role) return grant;
  const [updated] = await ctx.db
    .update(grants)
    .set({ role, grantedBy: ctx.userId })
    .where(eq(grants.id, grantId))
    .returning();
  await audit(ctx, {
    action: "grant.changed",
    resourceType: grant.resourceType,
    resourceId: grant.resourceId,
    details: { grantId, userId: grant.userId, role, previousRole: grant.role },
  });
  await publishUserEvent(ctx.redis, grant.userId, { kind: grant.resourceType, id: grant.resourceId });
  return updated!;
}

/** Removes someone's access; people may also remove their own (leave). */
export async function removeGrant(ctx: Ctx, grantId: string) {
  const { grant, r } = await loadGrant(ctx, grantId);
  refuse(
    checkGrantChange({
      actorRole: r.role,
      targetIsOwner: false,
      targetIsActor: grant.userId === ctx.userId,
      action: "remove",
    }),
  );
  await ctx.db.delete(grants).where(eq(grants.id, grantId));
  await audit(ctx, {
    action: "grant.removed",
    resourceType: grant.resourceType,
    resourceId: grant.resourceId,
    details: { grantId, userId: grant.userId, role: grant.role },
  });
  await publishUserEvent(ctx.redis, grant.userId, { kind: grant.resourceType, id: grant.resourceId });
  return grant;
}

/** Deletes every grant on a resource that is going away (grants have no foreign key to it). */
export async function dropGrants(ctx: Ctx, resource: ResourceRef) {
  await ctx.db
    .delete(grants)
    .where(and(eq(grants.resourceType, resource.type), eq(grants.resourceId, resource.id)));
}

/** For the Access Sharing page: grants on what the user owns, and grants the user holds. */
export async function sharingOverview(ctx: Ctx) {
  const ownedProps = await ctx.db
    .select({ id: properties.id, name: properties.name })
    .from(properties)
    .where(eq(properties.ownerId, ctx.userId));
  const ownedReps = await ctx.db
    .select({ id: repeaters.id, name: repeaters.name })
    .from(repeaters)
    .where(eq(repeaters.ownerId, ctx.userId));
  const names = new Map<string, string>([...ownedProps, ...ownedReps].map((r) => [r.id, r.name]));
  const byMe = names.size
    ? await ctx.db
        .select({
          id: grants.id,
          resourceType: grants.resourceType,
          resourceId: grants.resourceId,
          role: grants.role,
          name: users.name,
          username: users.username,
          email: users.email,
        })
        .from(grants)
        .innerJoin(users, eq(users.id, grants.userId))
        .where(inArray(grants.resourceId, [...names.keys()]))
        .orderBy(asc(users.name))
    : [];

  const mine = await ctx.db
    .select({
      id: grants.id,
      resourceType: grants.resourceType,
      resourceId: grants.resourceId,
      role: grants.role,
    })
    .from(grants)
    .where(eq(grants.userId, ctx.userId));
  const propIds = mine.filter((g) => g.resourceType === "property").map((g) => g.resourceId);
  const repIds = mine.filter((g) => g.resourceType === "repeater").map((g) => g.resourceId);
  const [props, reps] = await Promise.all([
    propIds.length
      ? ctx.db
          .select({ id: properties.id, name: properties.name, ownerName: users.name })
          .from(properties)
          .innerJoin(users, eq(users.id, properties.ownerId))
          .where(inArray(properties.id, propIds))
      : [],
    repIds.length
      ? ctx.db
          .select({ id: repeaters.id, name: repeaters.name, ownerName: users.name })
          .from(repeaters)
          .innerJoin(users, eq(users.id, repeaters.ownerId))
          .where(inArray(repeaters.id, repIds))
      : [],
  ]);
  const resources = new Map([...props, ...reps].map((r) => [r.id, r]));
  const withMe = mine
    .filter((g) => resources.has(g.resourceId))
    .map((g) => ({
      ...g,
      name: resources.get(g.resourceId)!.name,
      ownerName: resources.get(g.resourceId)!.ownerName,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  // Group the grants on what I own by resource.
  const shared = new Map<string, { type: ResourceType; id: string; name: string; people: typeof byMe }>();
  for (const g of byMe) {
    const entry = shared.get(g.resourceId) ?? {
      type: g.resourceType,
      id: g.resourceId,
      name: names.get(g.resourceId)!,
      people: [],
    };
    entry.people.push(g);
    shared.set(g.resourceId, entry);
  }
  return {
    byMe: [...shared.values()].sort((a, b) => a.name.localeCompare(b.name)),
    withMe,
    ownsProperties: ownedProps.length > 0,
  };
}

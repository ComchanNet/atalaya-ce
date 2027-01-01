// Who may do what to a property or repeater. Pure functions, no I/O: the server's data access
// layer (apps/server/src/server/dal) resolves a user's role and asks these functions; nothing
// else decides access. Plan §8.

/** Roles a grant can give. */
export const GRANT_ROLES = ["admin", "editor", "viewer"] as const;
export type GrantRole = (typeof GRANT_ROLES)[number];

/** Owner is implicit (the resource's `owner_id`), never a grant, so it cannot be revoked. */
export type Role = "owner" | GrantRole;

export type ResourceType = "property" | "repeater";

const RANK: Record<Role, number> = { viewer: 1, editor: 2, admin: 3, owner: 4 };

export const atLeast = (role: Role | null | undefined, min: Role): boolean =>
  !!role && RANK[role] >= RANK[min];

/** The higher of two roles; `null` is no access. */
export function higher(a: Role | null, b: Role | null): Role | null {
  if (!a) return b;
  if (!b) return a;
  return RANK[a] >= RANK[b] ? a : b;
}

/**
 * Effective role on a resource: `owner` if the user owns it, otherwise the highest of the grants
 * that reach it (on a repeater: its own grant and its property's). Grants never reduce ownership.
 */
export function effectiveRole(input: {
  isOwner: boolean;
  grants: readonly (GrantRole | null | undefined)[];
}): Role | null {
  if (input.isOwner) return "owner";
  return input.grants.reduce<Role | null>((best, g) => higher(best, g ?? null), null);
}

/** Everything a role can be checked for. */
export const CAPABILITIES = {
  // Repeaters
  "repeater:view": "viewer", // status, last heard, telemetry
  "config:read": "editor", // view settings and re-read them from the repeater
  "config:write": "editor", // change settings that cannot strand a node
  "config:write:dangerous": "admin", // radio parameters and other dangerous settings
  "repeater:advert": "editor", // ask the repeater to advertise now: harmless, like a re-read
  "telemetry:request": "editor", // ask for a telemetry reading now, outside the schedule
  "repeater:reboot": "admin",
  "cli:use": "admin",
  "cli:control": "owner", // CLI lines that hand over the repeater or erase it
  "history:read": "admin", // every command and audit entry
  "history:read:limited": "editor", // own commands and settings history only
  "repeater:enrol": "owner", // sends the admin password through the owner's radio
  "repeater:move": "owner", // put it in a property or take it out
  "repeater:delete": "owner",
  // Properties
  "property:view": "viewer",
  "property:edit": "admin", // name, description, location
  "property:delete": "owner",
  // Both
  "grants:manage": "admin",
  "ownership:transfer": "owner",
} as const satisfies Record<string, Role>;

export type Capability = keyof typeof CAPABILITIES;

export function can(role: Role | null | undefined, capability: Capability): boolean {
  return atLeast(role, CAPABILITIES[capability]);
}

/** Every capability a role has, e.g. to send to the UI so it can hide what would be refused. */
export function capabilitiesOf(role: Role | null | undefined): Set<Capability> {
  return new Set((Object.keys(CAPABILITIES) as Capability[]).filter((c) => can(role, c)));
}

/** The setting-change capability a change needs. */
export const configCapability = (dangerous: boolean): Capability =>
  dangerous ? "config:write:dangerous" : "config:write";

export type GrantProblem =
  | "forbidden" // the actor may not manage grants on this resource
  | "owner" // the target owns the resource: ownership is not a grant
  | "self"; // people do not grant themselves access

/**
 * Whether `actorRole` may give, change or remove a grant on a resource. An Admin on a property
 * holds Admin on every repeater in it (through `effectiveRole`), so may manage grants on those
 * too; an Admin on one repeater may manage only that repeater's grants. Anyone may remove their
 * own grant (leave).
 */
export function checkGrantChange(input: {
  actorRole: Role | null;
  targetIsOwner: boolean;
  targetIsActor: boolean;
  action: "set" | "remove";
}): GrantProblem | null {
  if (input.targetIsOwner) return "owner";
  if (input.targetIsActor) return input.action === "remove" ? null : "self";
  return can(input.actorRole, "grants:manage") ? null : "forbidden";
}

export const roleLabel: Record<Role, string> = {
  owner: "Owner",
  admin: "Admin",
  editor: "Editor",
  viewer: "Viewer",
};

/** One line per grant role, for pickers. */
export const roleSummary: Record<GrantRole, string> = {
  admin:
    "Everything but deleting it or taking it over: settings, radio parameters, reboot, sharing, and the CLI except lines that hand it over or erase it, such as password, setperm and erase.",
  editor: "Telemetry, and settings that cannot strand a repeater.",
  viewer: "Telemetry and status only.",
};

import { describe, expect, it } from "vitest";
import {
  type Capability,
  type GrantRole,
  type Role,
  CAPABILITIES,
  can,
  capabilitiesOf,
  checkGrantChange,
  configCapability,
  effectiveRole,
} from "../src/index";

const ROLES: (Role | null)[] = ["owner", "admin", "editor", "viewer", null];

// The access-control table from plan §8, one row per capability. Order: owner, admin, editor, viewer, none.
const MATRIX: Record<Capability, [boolean, boolean, boolean, boolean, boolean]> = {
  "repeater:view": [true, true, true, true, false],
  "config:read": [true, true, true, false, false],
  "config:write": [true, true, true, false, false],
  "config:write:dangerous": [true, true, false, false, false],
  "repeater:advert": [true, true, true, false, false],
  "telemetry:request": [true, true, true, false, false],
  "repeater:reboot": [true, true, false, false, false],
  "cli:use": [true, true, false, false, false],
  "cli:control": [true, false, false, false, false],
  "history:read": [true, true, false, false, false],
  "history:read:limited": [true, true, true, false, false],
  "repeater:enrol": [true, false, false, false, false],
  "repeater:move": [true, false, false, false, false],
  "repeater:delete": [true, false, false, false, false],
  "property:view": [true, true, true, true, false],
  "property:edit": [true, true, false, false, false],
  "property:delete": [true, false, false, false, false],
  "grants:manage": [true, true, false, false, false],
  "ownership:transfer": [true, false, false, false, false],
};

describe("capability matrix", () => {
  it("covers every capability", () => {
    expect(Object.keys(MATRIX).sort()).toEqual(Object.keys(CAPABILITIES).sort());
  });

  for (const [capability, row] of Object.entries(MATRIX) as [Capability, boolean[]][]) {
    it(capability, () => {
      expect(ROLES.map((r) => can(r, capability))).toEqual(row);
    });
  }

  it("capabilitiesOf agrees with can", () => {
    for (const role of ROLES) {
      const set = capabilitiesOf(role);
      for (const c of Object.keys(CAPABILITIES) as Capability[]) expect(set.has(c)).toBe(can(role, c));
    }
  });

  it("dangerous settings need more than an editor", () => {
    expect(can("editor", configCapability(false))).toBe(true);
    expect(can("editor", configCapability(true))).toBe(false);
    expect(can("admin", configCapability(true))).toBe(true);
  });
});

describe("effective role", () => {
  const cases: [boolean, (GrantRole | null)[], Role | null][] = [
    [true, [], "owner"],
    [true, ["viewer"], "owner"], // a grant never reduces ownership
    [false, [], null],
    [false, [null, null], null],
    [false, ["viewer"], "viewer"],
    [false, ["viewer", "editor"], "editor"], // repeater grant below the property grant
    [false, ["admin", "viewer"], "admin"], // repeater grant above the property grant
    [false, [null, "editor"], "editor"], // property grant only
  ];
  for (const [isOwner, grants, expected] of cases) {
    it(`${isOwner ? "owner" : "not owner"} + [${grants.join(", ")}] → ${expected}`, () => {
      expect(effectiveRole({ isOwner, grants })).toBe(expected);
    });
  }
});

describe("grant changes", () => {
  const base = { targetIsOwner: false, targetIsActor: false, action: "set" as const };

  it("owners and admins manage grants; editors, viewers and strangers cannot", () => {
    expect(ROLES.map((actorRole) => checkGrantChange({ ...base, actorRole }))).toEqual([
      null,
      null,
      "forbidden",
      "forbidden",
      "forbidden",
    ]);
  });

  it("nobody can grant to, change or remove the owner", () => {
    for (const actorRole of ROLES)
      for (const action of ["set", "remove"] as const)
        expect(checkGrantChange({ actorRole, targetIsOwner: true, targetIsActor: false, action })).toBe(
          "owner",
        );
  });

  it("people cannot grant themselves access, but can always leave", () => {
    for (const actorRole of ROLES) {
      expect(checkGrantChange({ ...base, actorRole, targetIsActor: true })).toBe("self");
      expect(checkGrantChange({ ...base, actorRole, targetIsActor: true, action: "remove" })).toBeNull();
    }
  });
});

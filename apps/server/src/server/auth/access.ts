import { createAccessControl } from "better-auth/plugins/access";
import { adminAc, defaultStatements, userAc } from "better-auth/plugins/admin/access";

/**
 * Site roles. `site_admin` manages accounts; it grants no access to anyone's edges, radios or
 * repeaters, which are governed by ownership and grants.
 */
export const SITE_ROLES = ["site_admin", "user"] as const;
export type SiteRole = (typeof SITE_ROLES)[number];

export const ac = createAccessControl(defaultStatements);

export const roles = {
  site_admin: ac.newRole({ ...adminAc.statements }),
  user: ac.newRole({ ...userAc.statements }),
};

export function isSiteAdmin(user: { role?: string | null }): boolean {
  return (user.role ?? "").split(",").includes("site_admin");
}

import { createAccessControl } from "better-auth/plugins/access";
import { defaultStatements, userAc } from "better-auth/plugins/admin/access";

/**
 * Site roles. `site_admin` manages accounts; it grants no access to anyone's edges, radios or
 * repeaters, which are governed by ownership and grants. So it holds only what the Users page
 * does, and never `impersonate`: Better Auth's own admin role has it.
 */
export const SITE_ROLES = ["site_admin", "user"] as const;
export type SiteRole = (typeof SITE_ROLES)[number];

export const ac = createAccessControl(defaultStatements);

export const roles = {
  site_admin: ac.newRole({ user: ["create", "set-role", "ban", "set-password"], session: ["revoke"] }),
  user: ac.newRole({ ...userAc.statements }),
};

export function isSiteAdmin(user: { role?: string | null }): boolean {
  return (user.role ?? "").split(",").includes("site_admin");
}

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { auth } from "./auth";
import { isSiteAdmin } from "./access";

export const getSession = cache(async () => {
  // Read headers first: it marks the route dynamic before auth() needs the runtime environment.
  const h = await headers();
  return auth().api.getSession({ headers: h });
});

export type SessionUser = NonNullable<Awaited<ReturnType<typeof getSession>>>["user"];

/** For pages and actions: a signed-in user who has set their own password. */
export async function requireUser(): Promise<SessionUser> {
  const session = await getSession();
  if (!session) redirect("/sign-in");
  if (session.user.mustChangePassword) redirect("/change-password");
  return session.user;
}

export async function requireSiteAdmin(): Promise<SessionUser> {
  const user = await requireUser();
  if (!isSiteAdmin(user)) redirect("/");
  return user;
}

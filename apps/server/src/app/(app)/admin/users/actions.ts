"use server";
import { users } from "@atalaya/db";
import { and, count, eq, ne, or, isNull } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { z } from "zod";
import { auditUserAction } from "@/server/audit";
import { SETUP_MARKER, auth, updateUserFlags } from "@/server/auth/auth";
import { requireSiteAdmin } from "@/server/auth/session";
import { db } from "@/server/db";
import { authErrorMessage, type ActionState } from "@/server/errors";

const PATH = "/admin/users";

const createInput = z
  .object({
    name: z.string().trim().min(1, "Enter a name.").max(100),
    username: z
      .string()
      .trim()
      .toLowerCase()
      .min(3, "At least 3 characters.")
      .max(32)
      .regex(/^[a-z0-9_.-]+$/, "Letters, digits, dot, dash and underscore only."),
    email: z.email("Enter a valid email address.").trim().toLowerCase(),
    role: z.enum(["user", "site_admin"]),
    mode: z.enum(["link", "password"]),
    password: z.string().optional(),
  })
  .refine((v) => v.mode !== "password" || (v.password?.length ?? 0) >= 12, {
    path: ["password"],
    message: "Use at least 12 characters.",
  });

function fieldErrors(error: z.ZodError): Record<string, string> {
  return Object.fromEntries(error.issues.map((i) => [String(i.path[0]), i.message]));
}

export async function createUserAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await requireSiteAdmin();
  const parsed = createInput.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { ok: false, fieldErrors: fieldErrors(parsed.error) };
  const v = parsed.data;

  const [taken] = await db()
    .select({ username: users.username, email: users.email })
    .from(users)
    .where(or(eq(users.username, v.username), eq(users.email, v.email)))
    .limit(1);
  if (taken) {
    return {
      ok: false,
      fieldErrors:
        taken.username === v.username
          ? { username: "That username is taken." }
          : { email: "That email is in use." },
    };
  }

  const h = await headers();
  let userId: string;
  try {
    const { user } = await auth().api.createUser({
      body: {
        email: v.email,
        name: v.name,
        role: v.role,
        // With no password the user gets one from the emailed setup link.
        ...(v.mode === "password" ? { password: v.password } : {}),
        data: { username: v.username, displayUsername: v.username },
      },
      headers: h,
    });
    userId = user.id;
  } catch (error) {
    return { ok: false, message: authErrorMessage(error) };
  }
  await db()
    .update(users)
    .set({ username: v.username, displayUsername: v.username })
    .where(eq(users.id, userId));
  await updateUserFlags(userId, { createdBy: actor.id, mustChangePassword: v.mode === "password" });

  let message = `Created ${v.username}. Give them the temporary password; they must change it at first sign-in.`;
  if (v.mode === "link") {
    try {
      await auth().api.requestPasswordReset({
        body: { email: v.email, redirectTo: `/reset-password?${SETUP_MARKER}=1` },
      });
      message = `Created ${v.username} and emailed a setup link to ${v.email}.`;
    } catch {
      message = `Created ${v.username}, but the setup email failed. Use "Send setup link" to try again.`;
    }
  }
  await auditUserAction(actor.id, {
    action: "user.created",
    resourceType: "user",
    resourceId: userId,
    details: { username: v.username, email: v.email, role: v.role, mode: v.mode },
  });
  revalidatePath(PATH);
  return { ok: true, message };
}

const target = z.object({ userId: z.string().min(1) });

/** True when `userId` is the only enabled site admin. */
async function isLastActiveSiteAdmin(userId: string): Promise<boolean> {
  const [row] = await db()
    .select({ n: count() })
    .from(users)
    .where(
      and(
        eq(users.role, "site_admin"),
        ne(users.id, userId),
        or(eq(users.banned, false), isNull(users.banned)),
      ),
    );
  return (row?.n ?? 0) === 0;
}

async function loadTarget(formData: FormData) {
  const { userId } = target.parse(Object.fromEntries(formData));
  const [user] = await db().select().from(users).where(eq(users.id, userId)).limit(1);
  if (!user) throw new Error("User not found");
  return user;
}

export async function setDisabledAction(formData: FormData): Promise<ActionState> {
  const actor = await requireSiteAdmin();
  const user = await loadTarget(formData);
  const disable = formData.get("disable") === "true";
  if (disable && user.id === actor.id) return { ok: false, message: "You cannot disable your own account." };
  if (disable && user.role === "site_admin" && (await isLastActiveSiteAdmin(user.id))) {
    return { ok: false, message: "This is the last enabled site admin." };
  }
  try {
    const h = await headers();
    if (disable)
      await auth().api.banUser({
        body: { userId: user.id, banReason: "Disabled by a site admin" },
        headers: h,
      });
    else await auth().api.unbanUser({ body: { userId: user.id }, headers: h });
  } catch (error) {
    return { ok: false, message: authErrorMessage(error) };
  }
  await auditUserAction(actor.id, {
    action: disable ? "user.disabled" : "user.enabled",
    resourceType: "user",
    resourceId: user.id,
    details: { username: user.username },
  });
  revalidatePath(PATH);
  return { ok: true, message: `${user.username} ${disable ? "disabled" : "enabled"}.` };
}

export async function setRoleAction(formData: FormData): Promise<ActionState> {
  const actor = await requireSiteAdmin();
  const user = await loadTarget(formData);
  const role = z.enum(["user", "site_admin"]).parse(formData.get("role"));
  if (user.id === actor.id && role !== "site_admin")
    return { ok: false, message: "You cannot remove your own site admin role." };
  if (role !== "site_admin" && user.role === "site_admin" && (await isLastActiveSiteAdmin(user.id))) {
    return { ok: false, message: "This is the last enabled site admin." };
  }
  try {
    await auth().api.setRole({ body: { userId: user.id, role }, headers: await headers() });
  } catch (error) {
    return { ok: false, message: authErrorMessage(error) };
  }
  await auditUserAction(actor.id, {
    action: "user.role_changed",
    resourceType: "user",
    resourceId: user.id,
    details: { username: user.username, from: user.role, to: role },
  });
  revalidatePath(PATH);
  return {
    ok: true,
    message: `${user.username} is now ${role === "site_admin" ? "a site admin" : "a user"}.`,
  };
}

export async function sendSetupLinkAction(formData: FormData): Promise<ActionState> {
  const actor = await requireSiteAdmin();
  const user = await loadTarget(formData);
  try {
    await auth().api.requestPasswordReset({
      body: { email: user.email, redirectTo: `/reset-password?${SETUP_MARKER}=1` },
    });
  } catch (error) {
    return { ok: false, message: authErrorMessage(error, "The email could not be sent.") };
  }
  await auditUserAction(actor.id, {
    action: "user.setup_link_sent",
    resourceType: "user",
    resourceId: user.id,
    details: { username: user.username },
  });
  return { ok: true, message: `Emailed a password link to ${user.email}.` };
}

export async function setTemporaryPasswordAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const actor = await requireSiteAdmin();
  const user = await loadTarget(formData);
  const password = String(formData.get("password") ?? "");
  if (password.length < 12) return { ok: false, fieldErrors: { password: "Use at least 12 characters." } };
  try {
    const h = await headers();
    await auth().api.setUserPassword({ body: { userId: user.id, newPassword: password }, headers: h });
    await auth().api.revokeUserSessions({ body: { userId: user.id }, headers: h });
  } catch (error) {
    return { ok: false, message: authErrorMessage(error) };
  }
  await updateUserFlags(user.id, { mustChangePassword: true });
  await auditUserAction(actor.id, {
    action: "user.temporary_password_set",
    resourceType: "user",
    resourceId: user.id,
    details: { username: user.username },
  });
  revalidatePath(PATH);
  return {
    ok: true,
    message: `Set a temporary password for ${user.username}. They must change it at next sign-in.`,
  };
}

"use server";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import { auditUserAction } from "@/server/audit";
import { auth, updateUserFlags } from "@/server/auth/auth";
import { getSession } from "@/server/auth/session";
import { authErrorMessage, type ActionState } from "@/server/errors";

const input = z
  .object({
    currentPassword: z.string().min(1, "Enter your current password."),
    newPassword: z.string().min(12, "Use at least 12 characters.").max(128),
    confirm: z.string(),
  })
  .refine((v) => v.newPassword === v.confirm, { path: ["confirm"], message: "The passwords do not match." })
  .refine((v) => v.newPassword !== v.currentPassword, {
    path: ["newPassword"],
    message: "Choose a password different from the current one.",
  });

export async function changePasswordAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const session = await getSession();
  if (!session) redirect("/sign-in");

  const parsed = input.safeParse(Object.fromEntries(formData));
  if (!parsed.success) {
    const fieldErrors = Object.fromEntries(parsed.error.issues.map((i) => [String(i.path[0]), i.message]));
    return { ok: false, fieldErrors };
  }
  try {
    await auth().api.changePassword({
      body: {
        currentPassword: parsed.data.currentPassword,
        newPassword: parsed.data.newPassword,
        revokeOtherSessions: true,
      },
      headers: await headers(),
    });
  } catch (error) {
    const message = authErrorMessage(error);
    return {
      ok: false,
      fieldErrors:
        /password/i.test(message) && /invalid/i.test(message)
          ? { currentPassword: "The current password is incorrect." }
          : undefined,
      message,
    };
  }
  await updateUserFlags(session.user.id, { mustChangePassword: false });
  await auditUserAction(session.user.id, {
    action: "user.password_changed",
    resourceType: "user",
    resourceId: session.user.id,
    details: { forced: session.user.mustChangePassword ?? false },
  });
  redirect("/");
}

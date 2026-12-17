import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { SignOutButton } from "@/components/sign-out-button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { getSession } from "@/server/auth/session";
import { ChangePasswordForm } from "./change-password-form";

export const metadata: Metadata = { title: "Change password" };

export default async function ChangePasswordPage() {
  const session = await getSession();
  if (!session) redirect("/sign-in");
  const forced = session.user.mustChangePassword;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-2xl tracking-[-0.01em]">
          {forced ? "Choose your own password" : "Change password"}
        </CardTitle>
        <CardDescription>
          {forced
            ? "You signed in with a temporary password. Replace it to continue."
            : "Other sessions are signed out when you change it."}
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        <ChangePasswordForm />
        <SignOutButton variant="link" className="justify-self-center text-muted-foreground" />
      </CardContent>
    </Card>
  );
}

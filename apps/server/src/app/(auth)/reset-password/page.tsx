import type { Metadata } from "next";
import Link from "next/link";
import { Alert } from "@/components/ui/alert";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ResetPasswordForm } from "./reset-password-form";

export const metadata: Metadata = { title: "Choose a password" };

export default async function ResetPasswordPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const { token, error, setup } = await searchParams;
  const isSetup = setup === "1";

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-2xl tracking-[-0.01em]">
          {isSetup ? "Finish setting up your account" : "Choose a new password"}
        </CardTitle>
        <CardDescription>Use at least 12 characters.</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        {error || !token ? (
          <>
            <Alert variant="destructive">This link is invalid or has expired.</Alert>
            <Link
              href="/forgot-password"
              className="text-center text-[13px] font-medium text-primary-strong hover:text-link-hover"
            >
              Request a new link
            </Link>
          </>
        ) : (
          <ResetPasswordForm token={token} />
        )}
      </CardContent>
    </Card>
  );
}

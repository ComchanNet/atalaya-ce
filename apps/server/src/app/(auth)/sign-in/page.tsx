import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert } from "@/components/ui/alert";
import { env } from "@/env";
import { safeNextPath } from "@/lib/utils";
import { getSession } from "@/server/auth/session";
import { publicStrategies } from "@/server/auth/strategies";
import { SignInForm } from "./sign-in-form";

export const metadata: Metadata = { title: "Sign in" };

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const params = await searchParams;
  const next = safeNextPath(params.next);
  if (await getSession()) redirect(next as "/");
  const strategies = publicStrategies(env().ATALAYA_AUTH_STRATEGIES);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-2xl tracking-[-0.01em]">Sign in</CardTitle>
        <CardDescription>Accounts are created by a site admin.</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        {params.reset ? <Alert variant="success">Your password is set. Sign in with it now.</Alert> : null}
        <SignInForm next={next} strategies={strategies} />
      </CardContent>
    </Card>
  );
}

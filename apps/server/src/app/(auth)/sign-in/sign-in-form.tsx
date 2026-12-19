"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field } from "@/components/ui/label";
import { authClient } from "@/lib/auth-client";

type Strategy = { id: string; label: string; kind: "credentials" | "redirect" };

export function SignInForm({ next, strategies }: { next: string; strategies: Strategy[] }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const hasPassword = strategies.some((s) => s.id === "password");

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const identifier = String(form.get("identifier") ?? "").trim();
    const password = String(form.get("password") ?? "");
    setPending(true);
    setError(null);
    const result = identifier.includes("@")
      ? await authClient.signIn.email({ email: identifier, password })
      : await authClient.signIn.username({ username: identifier, password });
    setPending(false);
    if (result.error) {
      setError(
        result.error.code === "BANNED_USER"
          ? "This account is disabled. Ask a site admin."
          : result.error.status === 429
            ? "Too many attempts. Wait a minute and try again."
            : "The username or password is incorrect.",
      );
      return;
    }
    router.replace(next as "/");
    router.refresh();
  }

  return (
    <div className="grid gap-4">
      {hasPassword ? (
        <form method="post" onSubmit={onSubmit} className="grid gap-4" noValidate>
          {error ? <Alert variant="destructive">{error}</Alert> : null}
          <Field label="Username or email" htmlFor="identifier">
            <Input id="identifier" name="identifier" autoComplete="username" required autoFocus />
          </Field>
          <Field label="Password" htmlFor="password">
            <Input id="password" name="password" type="password" autoComplete="current-password" required />
          </Field>
          <Button type="submit" disabled={pending}>
            {pending ? "Signing in…" : "Sign in"}
          </Button>
          <Link
            href="/forgot-password"
            className="text-center text-[13px] font-medium text-primary-strong hover:text-link-hover"
          >
            Forgot your password?
          </Link>
        </form>
      ) : null}
      {/* Redirect strategies (OAuth/OIDC) render here once registered. */}
      {strategies
        .filter((s) => s.kind === "redirect")
        .map((s) => (
          <Button key={s.id} variant="outline" disabled>
            {s.label}
          </Button>
        ))}
    </div>
  );
}

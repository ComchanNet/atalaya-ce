"use client";
import { useActionState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field } from "@/components/ui/label";
import { changePasswordAction } from "./actions";

export function ChangePasswordForm() {
  const [state, action, pending] = useActionState(changePasswordAction, null);
  const err = state?.fieldErrors ?? {};

  return (
    <form action={action} className="grid gap-4">
      {state?.message && !state.fieldErrors ? <Alert variant="destructive">{state.message}</Alert> : null}
      <Field label="Current password" htmlFor="currentPassword" hint={err.currentPassword}>
        <Input
          id="currentPassword"
          name="currentPassword"
          type="password"
          autoComplete="current-password"
          required
          aria-invalid={!!err.currentPassword}
          autoFocus
        />
      </Field>
      <Field label="New password" htmlFor="newPassword" hint={err.newPassword ?? "At least 12 characters."}>
        <Input
          id="newPassword"
          name="newPassword"
          type="password"
          autoComplete="new-password"
          minLength={12}
          required
          aria-invalid={!!err.newPassword}
        />
      </Field>
      <Field label="Confirm new password" htmlFor="confirm" hint={err.confirm}>
        <Input
          id="confirm"
          name="confirm"
          type="password"
          autoComplete="new-password"
          required
          aria-invalid={!!err.confirm}
        />
      </Field>
      <Button type="submit" disabled={pending}>
        {pending ? "Saving…" : "Save password"}
      </Button>
    </form>
  );
}

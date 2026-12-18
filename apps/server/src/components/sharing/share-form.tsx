"use client";
import { GRANT_ROLES, roleLabel, roleSummary, type GrantRole } from "@atalaya/auth-policy";
import { useActionState, useState } from "react";
import { shareAction } from "@/app/(app)/sharing/actions";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/input";
import { Field } from "@/components/ui/label";

/** Gives an existing account access to a property or repeater. */
export function ShareForm({
  resourceType,
  resourceId,
}: {
  resourceType: "property" | "repeater";
  resourceId: string;
}) {
  const [role, setRole] = useState<GrantRole>("viewer");
  const [formKey, setFormKey] = useState(0);
  const [state, action, pending] = useActionState(
    async (prev: Awaited<ReturnType<typeof shareAction>>, fd: FormData) => {
      const r = await shareAction(prev, fd);
      if (r?.ok) setFormKey((k) => k + 1);
      return r;
    },
    null,
  );
  const err = state?.fieldErrors ?? {};
  return (
    <form key={formKey} action={action} className="grid gap-3">
      <input type="hidden" name="resourceType" value={resourceType} />
      <input type="hidden" name="resourceId" value={resourceId} />
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_160px_auto] sm:items-end">
        <Field label="Username or email" htmlFor={`share-${resourceId}`} hint={err.identifier}>
          <Input
            id={`share-${resourceId}`}
            name="identifier"
            required
            autoComplete="off"
            placeholder="someone@example.com"
            aria-invalid={!!err.identifier}
          />
        </Field>
        <Field label="Role" htmlFor={`share-role-${resourceId}`}>
          <Select
            id={`share-role-${resourceId}`}
            name="role"
            value={role}
            onChange={(e) => setRole(e.target.value as GrantRole)}
          >
            {GRANT_ROLES.map((r) => (
              <option key={r} value={r}>
                {roleLabel[r]}
              </option>
            ))}
          </Select>
        </Field>
        <Button type="submit" disabled={pending}>
          {pending ? "Sharing…" : "Share"}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">{roleSummary[role]}</p>
      {state?.message ? <Alert variant={state.ok ? "success" : "destructive"}>{state.message}</Alert> : null}
    </form>
  );
}

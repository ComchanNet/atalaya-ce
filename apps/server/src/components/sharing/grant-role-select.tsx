"use client";
import { GRANT_ROLES, roleLabel, type GrantRole } from "@atalaya/auth-policy";
import { useState, useTransition } from "react";
import { changeGrantAction } from "@/app/(app)/sharing/actions";
import { Select } from "@/components/ui/input";

/** Changes a grant's role as soon as a new one is picked. */
export function GrantRoleSelect({ grantId, role, name }: { grantId: string; role: GrantRole; name: string }) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string>();
  return (
    <span className="inline-flex flex-col gap-1">
      <Select
        aria-label={`Role for ${name}`}
        defaultValue={role}
        disabled={pending}
        className="h-9 w-32"
        onChange={(e) => {
          const fd = new FormData();
          fd.set("grantId", grantId);
          fd.set("role", e.target.value);
          start(async () => {
            const r = await changeGrantAction(fd);
            setError(r && !r.ok ? r.message : undefined);
          });
        }}
      >
        {GRANT_ROLES.map((r) => (
          <option key={r} value={r}>
            {roleLabel[r]}
          </option>
        ))}
      </Select>
      {error ? <span className="text-xs text-destructive-fg">{error}</span> : null}
    </span>
  );
}

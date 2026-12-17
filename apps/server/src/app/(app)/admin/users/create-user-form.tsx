"use client";
import { useActionState, useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/input";
import { Field, Label } from "@/components/ui/label";
import type { ActionState } from "@/server/errors";
import { createUserAction } from "./actions";

export function CreateUserForm() {
  const [mode, setMode] = useState<"link" | "password">("link");
  // Changing the key remounts the form, clearing its fields after a user is created.
  const [formKey, setFormKey] = useState(0);
  const [state, action, pending] = useActionState(async (prev: ActionState, fd: FormData) => {
    const result = await createUserAction(prev, fd);
    if (result?.ok) {
      setFormKey((k) => k + 1);
      setMode("link");
    }
    return result;
  }, null);
  const err = state?.fieldErrors ?? {};

  return (
    <form key={formKey} action={action} className="grid gap-4">
      {state?.message ? <Alert variant={state.ok ? "success" : "destructive"}>{state.message}</Alert> : null}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Name" htmlFor="name" hint={err.name}>
          <Input id="name" name="name" required aria-invalid={!!err.name} />
        </Field>
        <Field label="Username" htmlFor="username" hint={err.username ?? "Used to sign in."}>
          <Input id="username" name="username" required autoComplete="off" aria-invalid={!!err.username} />
        </Field>
        <Field label="Email" htmlFor="email" hint={err.email}>
          <Input id="email" name="email" type="email" required aria-invalid={!!err.email} />
        </Field>
        <Field label="Role" htmlFor="role">
          <Select id="role" name="role" defaultValue="user">
            <option value="user">User</option>
            <option value="site_admin">Site admin</option>
          </Select>
        </Field>
      </div>
      <fieldset className="grid gap-2">
        <legend className="mb-1 text-sm font-medium">Password</legend>
        <div className="flex flex-wrap gap-4 text-sm">
          <Label className="flex items-center gap-2 font-normal">
            <input
              type="radio"
              name="mode"
              value="link"
              checked={mode === "link"}
              onChange={() => setMode("link")}
            />
            Email a setup link
          </Label>
          <Label className="flex items-center gap-2 font-normal">
            <input
              type="radio"
              name="mode"
              value="password"
              checked={mode === "password"}
              onChange={() => setMode("password")}
            />
            Set a temporary password
          </Label>
        </div>
        {mode === "password" ? (
          <Field
            label="Temporary password"
            htmlFor="password"
            hint={err.password ?? "At least 12 characters. They must change it at first sign-in."}
          >
            <Input
              id="password"
              name="password"
              type="text"
              autoComplete="off"
              minLength={12}
              required
              aria-invalid={!!err.password}
            />
          </Field>
        ) : null}
      </fieldset>
      <div>
        <Button type="submit" disabled={pending}>
          {pending ? "Creating…" : "Create user"}
        </Button>
      </div>
    </form>
  );
}

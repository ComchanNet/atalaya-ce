"use client";
import { useActionState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { enrolAgainAction } from "../actions";

/** Sends the admin password again so the repeater trusts the radio (after a reset or a wrong password). */
export function EnrolForm({ repeaterId, radioName }: { repeaterId: string; radioName: string }) {
  const [state, action, pending] = useActionState(enrolAgainAction, null);
  return (
    <form action={action} className="flex flex-wrap items-start gap-2">
      <input type="hidden" name="repeaterId" value={repeaterId} />
      <div className="grid min-w-[240px] flex-1 gap-1">
        <label htmlFor="enrol-password" className="sr-only">
          Admin password
        </label>
        <Input
          id="enrol-password"
          type="password"
          name="password"
          required
          maxLength={64}
          autoComplete="off"
          placeholder="The repeater's admin password"
          aria-invalid={!!state?.fieldErrors?.password}
        />
        <span className="text-xs text-muted-foreground">Used once through {radioName}, never stored.</span>
      </div>
      <Button type="submit" disabled={pending}>
        {pending ? "Sending…" : "Log in again"}
      </Button>
      {state && !state.ok ? (
        <p className="w-full text-xs text-destructive-fg">
          {state.message ?? Object.values(state.fieldErrors ?? {})[0]}
        </p>
      ) : null}
    </form>
  );
}

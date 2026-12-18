"use client";
import { useActionState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { addRouteAction } from "../actions";

/** Adds a path someone knows, as relay hashes: it is then a candidate like a learned one. */
export function AddPathForm({ repeaterId }: { repeaterId: string }) {
  const [state, action, pending] = useActionState(addRouteAction, null);
  return (
    <form action={action} className="flex flex-wrap items-start gap-2">
      <input type="hidden" name="repeaterId" value={repeaterId} />
      <div className="grid min-w-[240px] flex-1 gap-1">
        <label htmlFor="add-path" className="sr-only">
          Relay hashes
        </label>
        <Input
          id="add-path"
          name="path"
          maxLength={400}
          autoComplete="off"
          spellCheck={false}
          className="font-mono"
          placeholder="e.g. a1 7f"
          aria-invalid={state ? !state.ok : undefined}
        />
      </div>
      <Button type="submit" variant="outline" disabled={pending}>
        {pending ? "Adding…" : "Add path"}
      </Button>
      {state ? (
        <p className={state.ok ? "w-full text-xs text-success-fg" : "w-full text-xs text-destructive-fg"}>
          {state.message}
        </p>
      ) : null}
    </form>
  );
}

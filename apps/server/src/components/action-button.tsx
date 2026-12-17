"use client";
import { useState, useTransition } from "react";
import type * as React from "react";
import { Button } from "@/components/ui/button";
import type { ActionState } from "@/server/errors";

/** Runs a server action with fixed fields, with an optional confirm prompt and inline error. */
export function ActionButton({
  action,
  fields,
  confirm,
  children,
  ...buttonProps
}: {
  action: (formData: FormData) => Promise<ActionState>;
  fields: Record<string, string>;
  confirm?: string;
  children: React.ReactNode;
} & Omit<React.ComponentProps<typeof Button>, "onClick" | "action">) {
  const [pending, start] = useTransition();
  const [state, setState] = useState<ActionState>(null);
  return (
    <span className="inline-flex flex-col items-start gap-1">
      <Button
        type="button"
        size="sm"
        variant="outline"
        {...buttonProps}
        disabled={pending || buttonProps.disabled}
        onClick={() => {
          if (confirm && !window.confirm(confirm)) return;
          const fd = new FormData();
          for (const [k, v] of Object.entries(fields)) fd.set(k, v);
          start(async () => setState(await action(fd)));
        }}
      >
        {children}
      </Button>
      {state && !state.ok ? (
        <span className="max-w-xs text-xs text-destructive-fg">{state.message}</span>
      ) : null}
    </span>
  );
}

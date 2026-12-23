"use client";
import { useState, useTransition } from "react";
import type * as React from "react";
import { useConfirm } from "@/components/confirm";
import { Button } from "@/components/ui/button";
import { attempt } from "@/lib/attempt";
import type { ActionState } from "@/server/errors";

/** Runs a server action with fixed fields, with an optional question first and an inline error. */
export function ActionButton({
  action,
  fields,
  confirm: question,
  children,
  ...buttonProps
}: {
  action: (formData: FormData) => Promise<ActionState>;
  fields: Record<string, string>;
  /** Asked first: a question, then what happens. The button's own label goes ahead. */
  confirm?: string;
  children: React.ReactNode;
} & Omit<React.ComponentProps<typeof Button>, "onClick" | "action">) {
  const [pending, start] = useTransition();
  const [state, setState] = useState<ActionState>(null);
  const { confirm, dialog } = useConfirm();
  const run = async () => {
    const destructive = buttonProps.variant?.startsWith("destructive") ?? false;
    if (question && !(await confirm({ text: question, action: children, destructive }))) return;
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) fd.set(k, v);
    start(async () => setState(await attempt(() => action(fd))));
  };
  return (
    <span className="inline-flex flex-col items-start gap-1">
      <Button
        type="button"
        size="sm"
        variant="outline"
        {...buttonProps}
        disabled={pending || buttonProps.disabled}
        onClick={() => void run()}
      >
        {children}
      </Button>
      {state && !state.ok ? (
        <span role="alert" className="max-w-xs text-xs text-destructive-fg">
          {state.message}
        </span>
      ) : null}
      {question ? dialog : null}
    </span>
  );
}

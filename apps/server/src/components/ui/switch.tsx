"use client";
import type * as React from "react";
import { cn } from "@/lib/utils";

/** An on/off switch. Name it with a `<label htmlFor>` on its `id`, or with `aria-label`. */
export function Switch({
  on,
  onChange,
  className,
  ...props
}: Omit<React.ComponentProps<"button">, "onChange" | "children"> & {
  on: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      onClick={() => onChange(!on)}
      className={cn(
        "relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50",
        on ? "bg-primary" : "bg-input",
        className,
      )}
      {...props}
    >
      <span
        className={cn(
          "inline-block size-5 rounded-full bg-white shadow transition-transform",
          on ? "translate-x-[22px]" : "translate-x-0.5",
        )}
      />
    </button>
  );
}

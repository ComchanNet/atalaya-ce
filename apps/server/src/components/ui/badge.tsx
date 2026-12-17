import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "@/lib/utils";

/** Status pill with an optional dot, as in the design. */
const badgeVariants = cva(
  "inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-semibold",
  {
    variants: {
      variant: {
        default: "bg-neutral-bg text-neutral-fg",
        primary: "bg-primary-soft text-primary-strong",
        success: "bg-success-bg text-success-fg",
        warning: "bg-warning-bg text-warning-fg",
        destructive: "bg-destructive-bg text-destructive-fg",
      },
    },
    defaultVariants: { variant: "default" },
  },
);

const dotColor = {
  default: "bg-neutral",
  primary: "bg-primary",
  success: "bg-success",
  warning: "bg-warning",
  destructive: "bg-destructive",
} as const;

export function Badge({
  className,
  variant,
  dot = true,
  pulse = false,
  children,
  ...props
}: React.ComponentProps<"span"> & VariantProps<typeof badgeVariants> & { dot?: boolean; pulse?: boolean }) {
  return (
    <span className={cn(badgeVariants({ variant }), className)} {...props}>
      {dot ? (
        <span
          aria-hidden
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            dotColor[variant ?? "default"],
            pulse && "pulse-dot",
          )}
        />
      ) : null}
      {children}
    </span>
  );
}

/** Small uppercase label above headings. */
export function Eyebrow({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      className={cn(
        "inline-block rounded-full border border-primary-line bg-primary-soft px-3 py-1 text-[11px] font-semibold uppercase tracking-[0.14em] text-primary-strong",
        className,
      )}
      {...props}
    />
  );
}

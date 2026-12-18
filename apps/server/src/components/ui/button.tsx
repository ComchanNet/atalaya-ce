import { cva, type VariantProps } from "class-variance-authority";
import { Slot } from "radix-ui";
import type * as React from "react";
import { cn } from "@/lib/utils";

const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-full font-medium transition-colors disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        default: "bg-primary font-semibold text-primary-foreground shadow-primary hover:bg-primary-hover",
        outline: "border border-control bg-card text-foreground hover:bg-muted",
        ghost: "text-foreground-2 hover:bg-muted hover:text-foreground",
        destructive: "bg-destructive-fg font-semibold text-white hover:bg-destructive-fg/90",
        "destructive-outline": "border border-control bg-card text-destructive-fg hover:bg-destructive-bg",
        link: "h-auto px-0 text-primary-strong hover:text-link-hover",
      },
      size: {
        default: "h-11 px-[18px]",
        sm: "h-9 px-3.5 text-[13px]",
        icon: "size-11",
      },
    },
    defaultVariants: { variant: "default", size: "default" },
  },
);

export function Button({
  className,
  variant,
  size,
  asChild = false,
  ...props
}: React.ComponentProps<"button"> & VariantProps<typeof buttonVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot.Root : "button";
  return <Comp className={cn(buttonVariants({ variant, size }), className)} {...props} />;
}

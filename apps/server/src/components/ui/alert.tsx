import type * as React from "react";
import { cn } from "@/lib/utils";

export function Alert({
  className,
  variant = "default",
  ...props
}: React.ComponentProps<"div"> & { variant?: "default" | "destructive" | "success" | "warning" | "info" }) {
  return (
    <div
      role={variant === "destructive" ? "alert" : "status"}
      className={cn(
        "rounded-xl border px-3 py-2.5 text-[13px] leading-normal",
        variant === "default" && "border-border bg-surface text-foreground-2",
        variant === "destructive" && "border-destructive-line bg-destructive-bg text-destructive-fg",
        variant === "success" && "border-success-line bg-success-bg text-success-fg",
        variant === "warning" && "border-warning-line bg-warning-bg text-warning-fg",
        variant === "info" && "border-info-line bg-info-bg text-info-fg",
        className,
      )}
      {...props}
    />
  );
}

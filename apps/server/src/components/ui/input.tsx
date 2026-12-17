import type * as React from "react";
import { cn } from "@/lib/utils";

const control =
  "flex h-10 w-full rounded-[10px] border border-input bg-card px-3 text-sm text-foreground placeholder:text-muted-foreground disabled:opacity-50 aria-invalid:border-[#e8a39b]";

export function Input({ className, ...props }: React.ComponentProps<"input">) {
  return <input className={cn(control, className)} {...props} />;
}

export function Select({ className, ...props }: React.ComponentProps<"select">) {
  return <select className={cn(control, "px-2", className)} {...props} />;
}

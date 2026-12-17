import type * as React from "react";
import { Eyebrow } from "@/components/ui/badge";

/** Page title block from the design: breadcrumb or eyebrow, large display heading, actions on the right. */
export function PageHeader({
  eyebrow,
  crumb,
  title,
  badge,
  description,
  actions,
}: {
  eyebrow?: string;
  crumb?: React.ReactNode;
  title: React.ReactNode;
  badge?: React.ReactNode;
  description?: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-4">
      <div className="grid min-w-0 gap-1">
        {eyebrow ? (
          <div className="mb-1.5">
            <Eyebrow>{eyebrow}</Eyebrow>
          </div>
        ) : null}
        {crumb ? <div className="text-[13px] text-muted-foreground">{crumb}</div> : null}
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="font-display text-[34px] font-semibold leading-[1.1] tracking-[-0.02em]">{title}</h1>
          {badge}
        </div>
        {description ? <p className="max-w-2xl text-[13px] text-muted-foreground">{description}</p> : null}
      </div>
      {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
    </header>
  );
}

/** Large empty state from the design. */
export function EmptyState({
  eyebrow,
  title,
  children,
  actions,
}: {
  eyebrow: string;
  title: string;
  children: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col items-start gap-3 px-2 py-6">
      <Eyebrow>{eyebrow}</Eyebrow>
      <h1 className="font-display text-[40px] font-semibold leading-tight tracking-[-0.02em]">{title}</h1>
      <div className="max-w-[560px] text-[17px] text-muted-foreground">{children}</div>
      {actions ? <div className="mt-3 flex flex-wrap gap-2">{actions}</div> : null}
    </div>
  );
}

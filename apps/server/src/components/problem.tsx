import type { ReactNode } from "react";

/** What a page shows instead of its content: something failed, or is not there. */
export function Problem({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="mx-auto grid w-full max-w-md justify-items-start gap-4 py-16">
      <h1 className="font-display text-[26px] font-semibold tracking-[-0.015em]">{title}</h1>
      {children}
    </div>
  );
}

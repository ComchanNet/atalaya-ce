"use client";
import {
  Activity,
  ChevronLeft,
  ChevronRight,
  History,
  Route,
  SlidersHorizontal,
  SquareTerminal,
  Users,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { textTone } from "@/lib/repeater-status";
import { cn } from "@/lib/utils";
import { badgeOf, RepeaterIcon, type ListItem } from "./repeater-list";

const icons: Record<string, LucideIcon> = {
  telemetry: Activity,
  settings: SlidersHorizontal,
  paths: Route,
  cli: SquareTerminal,
  activity: History,
  sharing: Users,
};

/** Which panel the middle column showed last, so the next one can slide in from the right side. */
let shownLast: "list" | "menu" | null = null;

/**
 * The middle column's content. Going from the list to a repeater's sections (or back) slides the new
 * panel in; the first page load and moves within one panel stay still.
 */
export function PanelSlide({ panel, children }: { panel: "list" | "menu"; children: React.ReactNode }) {
  const [from] = useState(() => (shownLast && shownLast !== panel ? panel : null));
  useEffect(() => {
    shownLast = panel;
  }, [panel]);
  return (
    <div
      className={cn(
        "flex flex-col gap-3.5 motion-reduce:animate-none",
        from === "menu" && "animate-slide-from-right",
        from === "list" && "animate-slide-from-left",
      )}
    >
      {children}
    </div>
  );
}

/** A repeater's sections, in place of the repeater list once one is picked. */
export function RepeaterMenu({
  repeater: r,
  sections,
  current,
}: {
  repeater: ListItem;
  sections: readonly (readonly [string, string])[];
  current: string;
}) {
  const s = badgeOf(r);
  return (
    <>
      <Link
        href="/"
        className="inline-flex min-h-9 items-center gap-1.5 self-start rounded-xl border border-border bg-card pl-2 pr-3 text-[13px] font-medium text-foreground-2 hover:border-primary-selected hover:text-foreground"
      >
        <ChevronLeft className="size-4" aria-hidden />
        All repeaters
      </Link>
      <div className="flex items-center gap-3 border-b border-border px-1 pb-3.5 pt-1">
        <span className="relative grid size-11 shrink-0 place-items-center rounded-xl bg-primary-soft text-primary-strong [&_svg]:size-5">
          <RepeaterIcon />
          {r.status === "pending" ? null : (
            <span
              aria-hidden
              className={cn(
                "absolute -bottom-0.5 -right-0.5 size-3 rounded-full border-2 border-surface",
                s.dot,
              )}
            />
          )}
        </span>
        <span className="min-w-0">
          <span className="block font-display [overflow-wrap:anywhere] text-xl font-semibold tracking-[-0.01em]">
            {r.name}
          </span>
          <span className={cn("block text-xs font-medium", textTone[s.variant])}>
            {s.label}
            {r.batteryPct !== null ? ` · ${r.batteryPct}% battery` : ""}
          </span>
        </span>
      </div>
      <nav aria-label="Repeater sections" className="flex flex-col gap-1">
        {sections.map(([key, label]) => {
          const Icon = icons[key] ?? Activity;
          const on = key === current;
          return (
            <Link
              key={key}
              href={`/repeaters/${r.id}?tab=${key}`}
              aria-current={on ? "page" : undefined}
              scroll={false}
              className={cn(
                "flex min-h-11 items-center gap-3 rounded-xl px-3 font-medium",
                on ? "bg-primary-soft text-primary-strong" : "text-foreground-2 hover:bg-muted",
              )}
            >
              <Icon className="size-5 shrink-0" aria-hidden strokeWidth={1.7} />
              <span className="flex-1">{label}</span>
              <ChevronRight className="size-4 opacity-45" aria-hidden />
            </Link>
          );
        })}
      </nav>
    </>
  );
}

"use client";
import {
  Activity,
  Check,
  ChevronDown,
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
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

/** The repeater's icon, name and state. The name is cut to one line: the page's heading has all of it. */
function RepeaterSummary({ repeater: r, inMenu = false }: { repeater: ListItem; inMenu?: boolean }) {
  const s = badgeOf(r);
  return (
    <>
      <span className="relative grid size-11 shrink-0 place-items-center rounded-xl bg-primary-soft text-primary-strong [&_svg]:size-5">
        <RepeaterIcon />
        {r.status === "pending" ? null : (
          <span
            aria-hidden
            className={cn(
              "absolute -bottom-0.5 -right-0.5 size-3 rounded-full border-2",
              inMenu ? "border-card" : "border-surface",
              s.dot,
            )}
          />
        )}
      </span>
      <span className="min-w-0">
        <span
          className={cn(
            "block truncate font-display font-semibold tracking-[-0.01em]",
            inMenu ? "text-base" : "text-xl",
          )}
        >
          {r.name}
        </span>
        <span className={cn("block text-xs font-medium", textTone[s.variant])}>
          {s.label}
          {r.batteryPct !== null ? ` · ${r.batteryPct}% battery` : ""}
        </span>
      </span>
    </>
  );
}

type MenuProps = {
  repeater: ListItem;
  sections: readonly (readonly [string, string])[];
  current: string;
};

/**
 * A repeater's sections, in place of the repeater list once one is picked. Where the middle column
 * stacks above the page (see RepeaterWorkspace), they fold into a drop-down so the page starts near
 * the top.
 */
export function RepeaterMenu(props: MenuProps) {
  return (
    <>
      <div className="flex items-center gap-2 min-[900px]:hidden">
        <SectionDropdown {...props} />
      </div>
      <div className="flex flex-col gap-3.5 max-[900px]:hidden">
        <SectionList {...props} />
      </div>
    </>
  );
}

function SectionDropdown({ repeater: r, sections, current }: MenuProps) {
  const CurrentIcon = icons[current] ?? Activity;
  return (
    <>
      <Link
        href="/"
        aria-label="All repeaters"
        className="grid size-11 shrink-0 place-items-center rounded-xl border border-border bg-card text-foreground-2 hover:border-primary-selected hover:text-foreground"
      >
        <ChevronLeft className="size-5" aria-hidden />
      </Link>
      <nav aria-label="Repeater sections" className="min-w-0 flex-1">
        <DropdownMenu>
          <DropdownMenuTrigger className="flex min-h-11 w-full items-center gap-3 rounded-xl border border-border bg-card px-3 text-left font-medium hover:border-primary-selected data-[state=open]:border-primary-selected data-[state=open]:bg-primary-soft data-[state=open]:text-primary-strong">
            <CurrentIcon className="size-5 shrink-0 text-primary-strong" aria-hidden strokeWidth={1.7} />
            <span className="flex-1">
              <span className="sr-only">Section: </span>
              {sections.find(([key]) => key === current)?.[1]}
            </span>
            <ChevronDown className="size-4 text-muted-foreground" aria-hidden />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            sideOffset={6}
            collisionPadding={8}
            className="max-h-(--radix-dropdown-menu-content-available-height) w-(--radix-dropdown-menu-trigger-width) overflow-y-auto"
          >
            <DropdownMenuLabel className="mb-1.5 flex items-center gap-3 border-b border-border px-2 pt-1.5">
              <RepeaterSummary repeater={r} inMenu />
            </DropdownMenuLabel>
            {sections.map(([key, label]) => {
              const Icon = icons[key] ?? Activity;
              const on = key === current;
              return (
                <DropdownMenuItem
                  key={key}
                  asChild
                  className={cn(
                    "min-h-11 gap-3 font-medium",
                    on ? "bg-primary-soft text-primary-strong" : "text-foreground-2",
                  )}
                >
                  <Link
                    href={`/repeaters/${r.id}?tab=${key}`}
                    aria-current={on ? "page" : undefined}
                    scroll={false}
                  >
                    <Icon className="size-5! shrink-0" aria-hidden strokeWidth={1.7} />
                    <span className="flex-1">{label}</span>
                    {on ? <Check aria-hidden /> : null}
                  </Link>
                </DropdownMenuItem>
              );
            })}
          </DropdownMenuContent>
        </DropdownMenu>
      </nav>
    </>
  );
}

function SectionList({ repeater: r, sections, current }: MenuProps) {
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
        <RepeaterSummary repeater={r} />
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

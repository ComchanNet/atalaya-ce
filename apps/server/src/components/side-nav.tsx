"use client";
import { PanelLeft } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";
import { Wordmark } from "@/components/logo";
import { MENU_COOKIE } from "@/lib/menu";
import { cn } from "@/lib/utils";

export interface MenuRadio {
  id: string;
  edgeId: string;
  name: string;
  detail: string;
  tone: "online" | "busy" | "error" | "offline";
}

const toneDot: Record<MenuRadio["tone"], string> = {
  online: "bg-success",
  busy: "bg-warning",
  error: "bg-destructive",
  offline: "bg-neutral",
};

type Section = "equipment" | "sharing" | "settings";

function sectionOf(pathname: string): Section {
  if (pathname.startsWith("/sharing")) return "sharing";
  if (["/settings", "/edges", "/admin", "/properties"].some((p) => pathname.startsWith(p))) return "settings";
  return "equipment";
}

function EquipmentIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M5 9a7 7 0 0 1 14 0M8.5 9a3.5 3.5 0 0 1 7 0" />
      <path d="M12 11v10M8 21h8" />
    </svg>
  );
}
function SharingIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="9" cy="8" r="3.5" />
      <path d="M2.5 20a6.5 6.5 0 0 1 13 0" />
      <path d="M16 4.5a3.5 3.5 0 0 1 0 7M18 14a6.5 6.5 0 0 1 3.5 6" />
    </svg>
  );
}
function SettingsIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0" />
      <circle cx="16" cy="6" r="2" />
      <circle cx="10" cy="12" r="2" />
      <circle cx="18" cy="18" r="2" />
    </svg>
  );
}

const items = [
  { id: "equipment", href: "/", label: "Equipment", Icon: EquipmentIcon },
  { id: "sharing", href: "/sharing", label: "Access Sharing", Icon: SharingIcon },
  { id: "settings", href: "/settings", label: "Settings", Icon: SettingsIcon },
] as const;

/** A repeater's own pages, where the menu folds away to make room for the repeater's sections. */
function isRepeaterPage(pathname: string): boolean {
  return /^\/repeaters\/[^/]+/.test(pathname);
}

export function SideNav({ initialCollapsed, radios }: { initialCollapsed: boolean; radios: MenuRadio[] }) {
  const pathname = usePathname();
  // The user's own choice, kept in a cookie.
  const [saved, setSaved] = useState(initialCollapsed);
  // On a repeater's pages the menu starts folded; opening it there lasts until the user leaves them.
  const focused = isRepeaterPage(pathname);
  const [peek, setPeek] = useState<boolean | null>(null);
  const [wasFocused, setWasFocused] = useState(focused);
  if (wasFocused !== focused) {
    setWasFocused(focused);
    setPeek(null);
  }
  const collapsed = focused ? (peek ?? true) : saved;
  const current = sectionOf(pathname);
  const expanded = !collapsed;

  const toggle = () => {
    const next = !collapsed;
    if (focused) {
      setPeek(next);
      return;
    }
    setSaved(next);
    document.cookie = `${MENU_COOKIE}=${next ? "collapsed" : "expanded"}; path=/; max-age=31536000; samesite=lax`;
  };

  return (
    <nav
      aria-label="Main"
      className={cn(
        "sticky top-0 flex h-dvh shrink-0 self-start flex-col gap-1.5 overflow-y-auto overflow-x-hidden border-r transition-[width] duration-300 ease-out motion-reduce:transition-none border-border px-3 py-[18px] max-[820px]:static max-[820px]:h-auto max-[820px]:w-full max-[820px]:flex-row max-[820px]:flex-wrap max-[820px]:items-center max-[820px]:border-r-0 max-[820px]:border-b",
        expanded ? "w-[248px]" : "w-[76px]",
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2.5 px-1.5 pb-[18px] pt-1 max-[820px]:pb-1">
        <Link href="/" aria-label="Atalaya home" className="rounded-lg">
          <Wordmark collapsed={collapsed} />
        </Link>
        <button
          type="button"
          onClick={toggle}
          aria-label={collapsed ? "Expand menu" : "Collapse menu"}
          aria-expanded={expanded}
          className="grid size-8 place-items-center rounded-lg border border-border bg-card text-muted-foreground hover:bg-muted max-[820px]:hidden"
        >
          <PanelLeft className="size-4" aria-hidden />
        </button>
      </div>

      {items.map(({ id, href, label, Icon }) => {
        const on = current === id;
        return (
          <Link
            key={id}
            href={href}
            aria-current={on ? "page" : undefined}
            title={collapsed ? label : undefined}
            className={cn(
              "flex min-h-11 items-center gap-3 rounded-xl px-3 font-medium [&_svg]:size-5 [&_svg]:shrink-0",
              on ? "bg-primary-soft text-primary-strong" : "text-foreground-2 hover:bg-muted",
            )}
          >
            <Icon />
            {expanded ? (
              <span className="whitespace-nowrap">{label}</span>
            ) : (
              <span className="sr-only max-[820px]:not-sr-only max-[820px]:whitespace-nowrap">{label}</span>
            )}
          </Link>
        );
      })}

      <div className="mt-auto flex flex-col gap-2 pt-5 max-[820px]:hidden">
        {expanded ? (
          <span className="px-2 text-[11px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">
            Connected radios
          </span>
        ) : null}
        {radios.map((r) => (
          <Link
            key={r.id}
            href={`/edges/${r.edgeId}`}
            title={`${r.name} · ${r.detail}`}
            className="flex items-center gap-2.5 rounded-xl border border-border bg-card p-2.5 hover:border-primary-selected"
          >
            <span className={cn("mx-px size-2.5 shrink-0 rounded-full", toneDot[r.tone])} aria-hidden />
            {expanded ? (
              <span className="min-w-0">
                <span className="block text-[13px] font-semibold [overflow-wrap:anywhere]">{r.name}</span>
                <span className="block text-xs text-muted-foreground [overflow-wrap:anywhere]">
                  {r.detail}
                </span>
              </span>
            ) : (
              <span className="sr-only">
                {r.name}, {r.detail}
              </span>
            )}
          </Link>
        ))}
        {expanded ? (
          <Link
            href="/edges"
            className="flex min-h-10 items-center justify-center rounded-xl border border-dashed border-primary-dash bg-card font-medium text-primary-strong hover:bg-primary-soft"
          >
            + Connect a radio
          </Link>
        ) : null}
      </div>
    </nav>
  );
}

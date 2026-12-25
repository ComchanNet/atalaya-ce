"use client";
import { Menu, PanelLeft, X } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Dialog } from "radix-ui";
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

/** The app's sections. Folded, only their icons show. */
function SectionLinks({ expanded, onPick }: { expanded: boolean; onPick?: () => void }) {
  const current = sectionOf(usePathname());
  return items.map(({ id, href, label, Icon }) => {
    const on = current === id;
    return (
      <Link
        key={id}
        href={href}
        onClick={onPick}
        aria-current={on ? "page" : undefined}
        title={expanded ? undefined : label}
        className={cn(
          "flex min-h-11 items-center gap-3 rounded-xl px-3 font-medium [&_svg]:size-5 [&_svg]:shrink-0",
          on ? "bg-primary-soft text-primary-strong" : "text-foreground-2 hover:bg-muted",
        )}
      >
        <Icon />
        <span className={expanded ? "whitespace-nowrap" : "sr-only"}>{label}</span>
      </Link>
    );
  });
}

/** The user's radios at the bottom of the menu. Folded, only their status dots show. */
function RadioLinks({
  radios,
  expanded,
  onPick,
}: {
  radios: MenuRadio[];
  expanded: boolean;
  onPick?: () => void;
}) {
  return (
    <div className="mt-auto flex flex-col gap-2 pt-5">
      {expanded ? (
        <span className="px-2 text-[11px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">
          Connected radios
        </span>
      ) : null}
      {radios.map((r) => (
        <Link
          key={r.id}
          href={`/edges/${r.edgeId}`}
          onClick={onPick}
          title={`${r.name} · ${r.detail}`}
          className="flex items-center gap-2.5 rounded-xl border border-border bg-card p-2.5 hover:border-primary-selected"
        >
          <span className={cn("mx-px size-2.5 shrink-0 rounded-full", toneDot[r.tone])} aria-hidden />
          {expanded ? (
            <span className="min-w-0">
              <span className="block text-[13px] font-semibold [overflow-wrap:anywhere]">{r.name}</span>
              <span className="block text-xs text-muted-foreground [overflow-wrap:anywhere]">{r.detail}</span>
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
          onClick={onPick}
          className="flex min-h-10 items-center justify-center rounded-xl border border-dashed border-primary-dash bg-card font-medium text-primary-strong hover:bg-primary-soft"
        >
          + Connect a radio
        </Link>
      ) : null}
    </div>
  );
}

/** A repeater's own pages, where the menu folds away to make room for the repeater's sections. */
function isRepeaterPage(pathname: string): boolean {
  return /^\/repeaters\/[^/]+/.test(pathname);
}

/** The menu beside the page. Narrow screens have MobileMenu in the top bar instead. */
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
        "sticky top-0 flex h-dvh shrink-0 self-start flex-col gap-1.5 overflow-y-auto overflow-x-hidden border-r transition-[width] duration-300 ease-out motion-reduce:transition-none border-border px-3 py-[18px] max-[820px]:hidden",
        expanded ? "w-[248px]" : "w-[76px]",
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2.5 px-1.5 pb-[18px] pt-1">
        <Link href="/" aria-label="Atalaya home" className="rounded-lg">
          <Wordmark collapsed={collapsed} />
        </Link>
        <button
          type="button"
          onClick={toggle}
          aria-label={collapsed ? "Expand menu" : "Collapse menu"}
          aria-expanded={expanded}
          className="grid size-8 place-items-center rounded-lg border border-border bg-card text-muted-foreground hover:bg-muted"
        >
          <PanelLeft className="size-4" aria-hidden />
        </button>
      </div>

      <SectionLinks expanded={expanded} />
      <RadioLinks radios={radios} expanded={expanded} />
    </nav>
  );
}

/** The same menu on narrow screens: a button in the top bar that opens it over the page. */
export function MobileMenu({ radios }: { radios: MenuRadio[] }) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  // The browser's back button leaves the page without a click in the menu.
  const [lastPath, setLastPath] = useState(pathname);
  if (lastPath !== pathname) {
    setLastPath(pathname);
    setOpen(false);
  }

  return (
    <div className="mr-auto flex items-center gap-1 min-[820px]:hidden">
      <Dialog.Root open={open} onOpenChange={setOpen}>
        <Dialog.Trigger
          aria-label="Open menu"
          className="grid size-11 place-items-center rounded-xl text-foreground-2 hover:bg-muted"
        >
          <Menu className="size-[22px]" aria-hidden />
        </Dialog.Trigger>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-50 bg-[rgba(21,19,43,0.48)]" />
          <Dialog.Content
            aria-describedby={undefined}
            className="fixed inset-y-0 left-0 z-50 flex w-[304px] max-w-[calc(100%-56px)] animate-slide-from-left flex-col overflow-y-auto bg-background px-3 pb-5 pt-1.5 shadow-dialog motion-reduce:animate-none"
          >
            <Dialog.Title className="sr-only">Menu</Dialog.Title>
            <div className="-mx-1 mb-2.5 flex items-center justify-between">
              <HomeLink onPick={close} className="pl-2.5" />
              <Dialog.Close
                aria-label="Close menu"
                className="grid size-11 place-items-center rounded-xl text-foreground-2 hover:bg-muted"
              >
                <X className="size-[22px]" aria-hidden />
              </Dialog.Close>
            </div>
            <nav aria-label="Main" className="flex flex-1 flex-col gap-1.5">
              <SectionLinks expanded onPick={close} />
              <RadioLinks radios={radios} expanded onPick={close} />
            </nav>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      <HomeLink />
    </div>
  );
}

function HomeLink({ onPick, className }: { onPick?: () => void; className?: string }) {
  return (
    <Link
      href="/"
      onClick={onPick}
      aria-label="Atalaya home"
      className={cn("flex min-h-11 items-center rounded-lg", className)}
    >
      <Wordmark />
    </Link>
  );
}

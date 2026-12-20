"use client";
import { Popover } from "radix-ui";
import { Bell, ChevronDown } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { authClient } from "@/lib/auth-client";
import { forgetPushOnSignOut } from "@/lib/push-sign-out";

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "") + (parts.length > 1 ? (parts.at(-1)?.[0] ?? "") : "")).toUpperCase() || "?";
}

function Avatar({ name, size }: { name: string; size: "sm" | "md" }) {
  return (
    <span
      aria-hidden
      className={
        "grid shrink-0 place-items-center rounded-full bg-ink font-display font-semibold text-white " +
        (size === "sm" ? "size-[34px] text-[13px]" : "size-10 text-sm")
      }
    >
      {initials(name)}
    </span>
  );
}

export function TopBar({
  user,
  siteAdmin,
}: {
  user: { name: string; email: string; username?: string | null };
  siteAdmin: boolean;
}) {
  const router = useRouter();
  const subtitle = siteAdmin ? "Site admin" : user.username ? `@${user.username}` : user.email;

  return (
    <div className="sticky top-0 z-10 flex min-h-16 items-center justify-end gap-3 border-b border-border bg-background/95 px-8 py-2.5 backdrop-blur max-sm:px-4">
      <Popover.Root>
        <Popover.Trigger
          aria-label="Notifications, none unread"
          className="grid size-11 place-items-center rounded-xl border border-border bg-card text-foreground-2 hover:bg-muted data-[state=open]:bg-primary-soft"
        >
          <Bell className="size-5" strokeWidth={1.7} aria-hidden />
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content
            align="end"
            sideOffset={10}
            aria-label="Notifications"
            className="z-50 w-[380px] max-w-[calc(100vw-32px)] overflow-hidden rounded-[18px] border border-border bg-card shadow-pop"
          >
            <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3.5">
              <h2 className="font-display text-base font-semibold">Notifications</h2>
            </div>
            <p className="px-4 py-6 text-[13px] text-muted-foreground">
              Nothing yet. Offline edges, stale repeaters and low batteries will show up here.
            </p>
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>

      <span className="h-7 w-px bg-border" aria-hidden />

      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label="Account menu"
          className="flex min-h-11 items-center gap-2.5 rounded-full border border-border bg-card py-1 pl-1 pr-2.5 text-left hover:bg-muted data-[state=open]:bg-primary-soft"
        >
          <Avatar name={user.name} size="sm" />
          <span className="flex flex-col leading-tight max-sm:hidden">
            <span className="text-[13px] font-semibold">{user.name}</span>
            <span className="text-xs text-muted-foreground">{subtitle}</span>
          </span>
          <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-[270px]">
          <DropdownMenuLabel className="mb-1.5 flex items-center gap-2.5 border-b border-border">
            <Avatar name={user.name} size="md" />
            <span className="flex min-w-0 flex-col">
              <span className="truncate font-semibold">{user.name}</span>
              <span className="truncate text-xs font-normal text-muted-foreground">{user.email}</span>
            </span>
          </DropdownMenuLabel>
          <DropdownMenuItem asChild>
            <Link href="/settings/account">Profile &amp; account</Link>
          </DropdownMenuItem>
          <DropdownMenuItem asChild>
            <Link href="/settings/notifications">Notifications</Link>
          </DropdownMenuItem>
          <DropdownMenuItem asChild>
            <Link href="/edges">Connected radios</Link>
          </DropdownMenuItem>
          {siteAdmin ? (
            <DropdownMenuItem asChild>
              <Link href="/admin/users">Users</Link>
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem asChild>
            <Link href="/change-password">Change password</Link>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            destructive
            onSelect={async () => {
              await forgetPushOnSignOut();
              await authClient.signOut();
              router.replace("/sign-in");
              router.refresh();
            }}
          >
            Sign out
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

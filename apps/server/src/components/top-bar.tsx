"use client";
import { ChevronDown } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { ReactNode } from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { NotificationBell } from "@/components/notification-bell";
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
  menu,
  user,
  siteAdmin,
}: {
  /** The main menu's button, on screens too narrow for the menu itself. */
  menu: ReactNode;
  user: { name: string; email: string; username?: string | null };
  siteAdmin: boolean;
}) {
  const router = useRouter();
  const subtitle = siteAdmin ? "Site admin" : user.username ? `@${user.username}` : user.email;

  return (
    <div className="sticky top-0 z-10 flex min-h-16 items-center justify-end gap-3 border-b border-border bg-background/95 px-8 py-2.5 backdrop-blur max-[820px]:min-h-0 max-[820px]:py-1.5 max-[820px]:pl-5 max-sm:gap-1 max-sm:pl-2 max-sm:pr-3">
      {menu}
      <NotificationBell />

      <span className="h-7 w-px bg-border max-sm:hidden" aria-hidden />

      <DropdownMenu>
        <DropdownMenuTrigger className="flex min-h-11 items-center gap-2.5 rounded-full border border-border bg-card py-1 pl-1 pr-2.5 text-left hover:bg-muted data-[state=open]:bg-primary-soft max-sm:w-11 max-sm:justify-center max-sm:border-transparent max-sm:bg-transparent max-sm:data-[state=open]:bg-primary-soft max-sm:p-0">
          <Avatar name={user.name} size="sm" />
          <span className="flex flex-col leading-tight max-sm:sr-only">
            <span className="text-[13px] font-semibold">{user.name}</span>
            <span className="text-xs text-muted-foreground">{subtitle}</span>
          </span>
          <span className="sr-only">Account menu</span>
          <ChevronDown className="size-3.5 text-muted-foreground max-sm:hidden" aria-hidden />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-[270px]">
          <DropdownMenuLabel className="mb-1.5 flex items-center gap-2.5 border-b border-border">
            <Avatar name={user.name} size="md" />
            <span className="flex min-w-0 flex-col">
              <span className="font-semibold [overflow-wrap:anywhere]">{user.name}</span>
              <span className="text-xs font-normal text-muted-foreground [overflow-wrap:anywhere]">
                {user.email}
              </span>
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

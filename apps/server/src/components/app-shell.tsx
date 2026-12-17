import { LayoutDashboard, Router, Users } from "lucide-react";
import Link from "next/link";
import { Wordmark } from "@/components/logo";
import { NavLink } from "@/components/nav-link";
import { SignOutButton } from "@/components/sign-out-button";

export function AppShell({
  user,
  siteAdmin,
  children,
}: {
  user: { name: string; username?: string | null };
  siteAdmin: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className="grid min-h-dvh md:grid-cols-[15rem_1fr]">
      <aside className="flex flex-col gap-6 border-b border-border bg-card px-4 py-5 md:border-r md:border-b-0">
        <Link href="/" className="px-2">
          <Wordmark />
        </Link>
        <nav className="grid gap-0.5" aria-label="Main">
          <NavLink href="/" icon={<LayoutDashboard />}>
            Dashboard
          </NavLink>
          <NavLink href="/edges" icon={<Router />}>
            Edges
          </NavLink>
          {siteAdmin ? (
            <>
              <p className="mt-4 px-2 pb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                Site admin
              </p>
              <NavLink href="/admin/users" icon={<Users />}>
                Users
              </NavLink>
            </>
          ) : null}
        </nav>
        <div className="mt-auto grid gap-2 border-t border-border pt-4">
          <div className="px-2 text-sm">
            <p className="font-medium">{user.name}</p>
            {user.username ? <p className="text-xs text-muted-foreground">@{user.username}</p> : null}
          </div>
          <div className="flex flex-wrap gap-1">
            <Link
              href="/change-password"
              className="rounded-md px-2 py-1.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              Change password
            </Link>
            <SignOutButton className="text-xs text-muted-foreground" />
          </div>
        </div>
      </aside>
      <main className="min-w-0 px-5 py-6 md:px-10 md:py-8">{children}</main>
    </div>
  );
}

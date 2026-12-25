import { LiveRefresh } from "@/components/live-refresh";
import { MobileMenu, SideNav, type MenuRadio } from "@/components/side-nav";
import { TopBar } from "@/components/top-bar";

export function AppShell({
  user,
  siteAdmin,
  menuCollapsed,
  radios,
  children,
}: {
  user: { name: string; email: string; username?: string | null };
  siteAdmin: boolean;
  menuCollapsed: boolean;
  radios: MenuRadio[];
  children: React.ReactNode;
}) {
  return (
    <div className="flex min-h-dvh flex-wrap bg-background">
      <LiveRefresh />
      <SideNav initialCollapsed={menuCollapsed} radios={radios} />
      <div className="flex min-w-0 flex-[999_1_560px] flex-col">
        <TopBar menu={<MobileMenu radios={radios} />} user={user} siteAdmin={siteAdmin} />
        <main className="flex min-w-0 flex-1 flex-col gap-5 px-8 pb-12 pt-6 max-sm:px-4">{children}</main>
      </div>
    </div>
  );
}

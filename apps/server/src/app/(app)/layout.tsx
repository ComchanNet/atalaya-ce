import { AppShell } from "@/components/app-shell";
import { isSiteAdmin } from "@/server/auth/access";
import { requireUser } from "@/server/auth/session";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUser();
  return (
    <AppShell user={{ name: user.name, username: user.username }} siteAdmin={isSiteAdmin(user)}>
      {children}
    </AppShell>
  );
}

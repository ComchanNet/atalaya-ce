import { edges, radios } from "@atalaya/db";
import type { TransportConfig } from "@atalaya/protocol";
import { and, asc, eq, inArray } from "drizzle-orm";
import { cookies } from "next/headers";
import { after } from "next/server";
import { AppShell } from "@/components/app-shell";
import { PushKeeper } from "@/components/push-keeper";
import type { MenuRadio } from "@/components/side-nav";
import { MENU_COOKIE } from "@/lib/menu";
import { isSiteAdmin } from "@/server/auth/access";
import { requireUser } from "@/server/auth/session";
import { rememberBrowser } from "@/server/browser";
import { db } from "@/server/db";
import { edgesOnline } from "@/server/gateway/bus";
import { pushWebConfig } from "@/server/push";
import { browserLocale } from "@/server/locale";
import { redis } from "@/server/redis";
import { browserTimeZone } from "@/server/time-zone";

const transportName = { usb: "USB", tcp: "TCP", simulated: "Simulated" } as const;

/** Confirmed radios for the menu, with a status dot. */
async function menuRadios(userId: string): Promise<MenuRadio[]> {
  const rows = await db()
    .select({
      id: radios.id,
      edgeId: radios.edgeId,
      name: radios.name,
      transport: radios.transportConfig,
      status: radios.status,
      linkStatus: radios.linkStatus,
      edgeName: edges.name,
    })
    .from(radios)
    .innerJoin(edges, eq(edges.id, radios.edgeId))
    .where(and(eq(radios.ownerId, userId), inArray(radios.status, ["active", "disabled"])))
    .orderBy(asc(radios.createdAt))
    .limit(8);
  const online = await edgesOnline(redis(), [...new Set(rows.map((r) => r.edgeId))]);
  return rows.map((r) => {
    const kind = transportName[(r.transport as TransportConfig).kind];
    const via = `${kind} · ${r.edgeName}`;
    if (r.status === "disabled") return { ...r, tone: "offline", detail: `Disabled · ${r.edgeName}` };
    if (!online.has(r.edgeId)) return { ...r, tone: "offline", detail: `Edge offline · ${r.edgeName}` };
    if (r.linkStatus === "connected") return { ...r, tone: "online", detail: via };
    if (r.linkStatus === "error") return { ...r, tone: "error", detail: `Link error · ${r.edgeName}` };
    return { ...r, tone: "busy", detail: `Connecting · ${r.edgeName}` };
  });
}

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUser();
  const [jar, radioList, timeZone, locale] = await Promise.all([
    cookies(),
    menuRadios(user.id),
    browserTimeZone(),
    browserLocale(),
  ]);
  // Notifications are written with no browser to ask. A page is not worth failing for this.
  after(() => rememberBrowser(db(), user.id, { timeZone, locale }).catch(() => undefined));
  return (
    <AppShell
      user={{ name: user.name, email: user.email, username: user.username }}
      siteAdmin={isSiteAdmin(user)}
      menuCollapsed={jar.get(MENU_COOKIE)?.value === "collapsed"}
      radios={radioList}
    >
      <PushKeeper config={pushWebConfig()} userId={user.id} />
      {children}
    </AppShell>
  );
}

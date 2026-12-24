import { edges, mqttBrokers, properties, radios } from "@atalaya/db";
import { and, count, eq, isNull } from "drizzle-orm";
import { ChevronRight } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { ServerVersion } from "@/components/server-version";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { isSiteAdmin } from "@/server/auth/access";
import { requireUser } from "@/server/auth/session";
import { db } from "@/server/db";

export const metadata: Metadata = { title: "Settings" };

function Row({
  href,
  title,
  body,
  meta,
}: {
  href:
    | "/edges"
    | "/properties"
    | "/settings/brokers"
    | "/settings/notifications"
    | "/settings/account"
    | "/admin/users"
    | "/admin/audit";
  title: string;
  body: string;
  meta?: React.ReactNode;
}) {
  return (
    <Link
      href={href}
      className="flex items-center gap-4 border-b border-border-soft px-5 py-4 last:border-0 hover:bg-surface"
    >
      <span className="grid min-w-0 flex-1 gap-0.5">
        <span className="font-display text-base font-semibold">{title}</span>
        <span className="text-[13px] text-muted-foreground">{body}</span>
      </span>
      {meta}
      <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
    </Link>
  );
}

export default async function SettingsPage() {
  const user = await requireUser();
  const [[e], [r], [p], [b]] = await Promise.all([
    db()
      .select({ n: count() })
      .from(edges)
      .where(and(eq(edges.ownerId, user.id), isNull(edges.revokedAt))),
    db()
      .select({ n: count() })
      .from(radios)
      .where(and(eq(radios.ownerId, user.id), eq(radios.status, "active"))),
    db().select({ n: count() }).from(properties).where(eq(properties.ownerId, user.id)),
    db().select({ n: count() }).from(mqttBrokers).where(eq(mqttBrokers.ownerId, user.id)),
  ]);

  return (
    <div className="grid max-w-3xl grid-cols-[minmax(0,1fr)] gap-5">
      <PageHeader eyebrow="Settings" title="Workspace settings" />
      <Card className="overflow-hidden">
        <Row
          href="/edges"
          title="Connected radios"
          body="Edge clients and the companion radios they connect: add, test and confirm radios, rotate keys."
          meta={
            <Badge variant={r?.n ? "success" : "default"}>
              {r?.n ?? 0} {r?.n === 1 ? "radio" : "radios"} · {e?.n ?? 0} {e?.n === 1 ? "edge" : "edges"}
            </Badge>
          }
        />
        <Row
          href="/properties"
          title="Properties"
          body="Create and rename properties, group repeaters in them, and share a whole property at once."
          meta={
            <Badge variant={p?.n ? "primary" : "default"}>
              {p?.n ?? 0} {p?.n === 1 ? "property" : "properties"}
            </Badge>
          }
        />
        <Row
          href="/settings/brokers"
          title="MQTT brokers"
          body="Where observer radios publish the packets they hear, for services such as CoreScope."
          meta={
            <Badge variant={b?.n ? "primary" : "default"}>
              {b?.n ?? 0} {b?.n === 1 ? "broker" : "brokers"}
            </Badge>
          }
        />
        <Row
          href="/settings/notifications"
          title="Notifications"
          body="Choose what Atalaya tells you about, and how."
        />
        <Row
          href="/settings/account"
          title="Profile & account"
          body={`Signed in as ${user.name} (${user.username ? `@${user.username}` : user.email}). Light or dark mode, and your password.`}
        />
        {isSiteAdmin(user) ? (
          <Row
            href="/admin/users"
            title="Users"
            body="Create accounts and manage who can sign in. Site admins only."
            meta={<Badge variant="primary">Site admin</Badge>}
          />
        ) : null}
        {isSiteAdmin(user) ? (
          <Row
            href="/admin/audit"
            title="Audit log"
            body="Check the audit chain for tampering, and see account events. Site admins only."
            meta={<Badge variant="primary">Site admin</Badge>}
          />
        ) : null}
      </Card>
      <ServerVersion />
    </div>
  );
}

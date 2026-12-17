import { edges, radios, repeaters } from "@atalaya/db";
import { count, eq } from "drizzle-orm";
import { Antenna, RadioTower, Router } from "lucide-react";
import type { Metadata } from "next";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { requireUser } from "@/server/auth/session";
import { db } from "@/server/db";

export const metadata: Metadata = { title: "Dashboard" };

export default async function DashboardPage() {
  const user = await requireUser();
  const [[e], [r], [rp]] = await Promise.all([
    db().select({ n: count() }).from(edges).where(eq(edges.ownerId, user.id)),
    db().select({ n: count() }).from(radios).where(eq(radios.ownerId, user.id)),
    db().select({ n: count() }).from(repeaters).where(eq(repeaters.ownerId, user.id)),
  ]);
  const tiles = [
    { label: "Edges", value: e?.n ?? 0, icon: Router, hint: "Clients that connect your radios" },
    { label: "Radios", value: r?.n ?? 0, icon: Antenna, hint: "Companion radios on your edges" },
    { label: "Repeaters", value: rp?.n ?? 0, icon: RadioTower, hint: "Repeaters you manage" },
  ];
  const empty = tiles.every((t) => t.value === 0);

  return (
    <div className="grid max-w-5xl gap-6">
      <header>
        <h1 className="text-2xl font-semibold tracking-tight">Dashboard</h1>
        <p className="text-sm text-muted-foreground">Welcome, {user.name}.</p>
      </header>
      <section className="grid gap-4 sm:grid-cols-3" aria-label="Summary">
        {tiles.map(({ label, value, icon: Icon, hint }) => (
          <Card key={label}>
            <CardHeader className="flex flex-row items-center justify-between pb-1">
              <CardDescription className="font-medium text-foreground">{label}</CardDescription>
              <Icon className="size-4 text-muted-foreground" aria-hidden />
            </CardHeader>
            <CardContent>
              <p className="text-3xl font-semibold tabular-nums">{value}</p>
              <p className="text-xs text-muted-foreground">{hint}</p>
            </CardContent>
          </Card>
        ))}
      </section>
      {empty ? (
        <Card>
          <CardHeader>
            <CardTitle>Nothing to show yet</CardTitle>
            <CardDescription>
              Your repeaters appear here once an edge client is connected and a companion radio is added. Edge
              setup arrives in the next release.
            </CardDescription>
          </CardHeader>
        </Card>
      ) : null}
    </div>
  );
}
